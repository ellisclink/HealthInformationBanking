// Parse/cloud/lib/ccda.js
// Parses a C-CDA XML file into plain JSON. Does NOT write to the database.
// Never log the XML or the parsed result (health data).
// camaro starts a background thread and needs Node 20+, so it is loaded only when a C-CDA file is actually read (not when Cloud Code starts)
let transform = null;
const loadCamaro = () => (transform = transform || require("camaro").transform);

const MAX_BYTES = 8 * 1024 * 1024;
const ln = (n) => `*[local-name()='${n}']`;
// A section matches on any of its template IDs.
const sec = (ids) => `//${ln("section")}[${ln("templateId")}[${ids.map((id) => `@root='2.16.840.1.113883.10.20.22.${id}'`).join(" or ")}]]`;

// C-CDA R2.1 section template IDs: "entries required" (ends .1) and "entries optional"
const SECTIONS = {
  medications: ["2.1.1", "2.1"],
  problems: ["2.5.1", "2.5"],
  allergies: ["2.6.1", "2.6"],
  immunizations: ["2.2.1", "2.2"],
  vitals: ["2.4.1", "2.4"],
  procedures: ["2.7.1", "2.7"],
  social: ["2.17"],
};

// Each table is read with its own headers, one <tr> at a time, so columns can't drift out of line.
// Columns are matched by header text, not by position. Row-header <th> cells count as cells.
const sectionTemplate = (ids) => ({
  tables: [`${sec(ids)}//${ln("table")}`, {
    headers: [`./${ln("thead")}//${ln("th")}`, "normalize-space(.)"],
    rows: [`./${ln("tbody")}/${ln("tr")}`, {
      cells: ["*[local-name()='td' or local-name()='th']", "normalize-space(.)"],
      tds: "count(*[local-name()='td'])",
    }],
  }],
});

const template = {
  isCcda: `count(//${ln("ClinicalDocument")})`,
  patient: {
    givenName: `//${ln("recordTarget")}//${ln("patient")}/${ln("name")}/${ln("given")}`,
    familyName: `//${ln("recordTarget")}//${ln("patient")}/${ln("name")}/${ln("family")}`,
    birthDate: `//${ln("recordTarget")}//${ln("birthTime")}/@value`,
    gender: `//${ln("recordTarget")}//${ln("administrativeGenderCode")}/@displayName`,
    maritalStatus: `//${ln("recordTarget")}//${ln("maritalStatusCode")}/@displayName`,
    street: `//${ln("recordTarget")}/${ln("patientRole")}/${ln("addr")}/${ln("streetAddressLine")}`,
    city: `//${ln("recordTarget")}/${ln("patientRole")}/${ln("addr")}/${ln("city")}`,
    state: `//${ln("recordTarget")}/${ln("patientRole")}/${ln("addr")}/${ln("state")}`,
    postalCode: `//${ln("recordTarget")}/${ln("patientRole")}/${ln("addr")}/${ln("postalCode")}`,
    telephone: `//${ln("recordTarget")}/${ln("patientRole")}/${ln("telecom")}[1]/@value`,
  },
  ...Object.fromEntries(Object.entries(SECTIONS).map(([k, ids]) => [k, sectionTemplate(ids)])),
};

// Turn one table { headers, rows:[{cells}] } into [{ "medication": "...", "status": "..." }, ...]
function tableObjects({ headers = [], rows = [] }) {
  const keys = headers.map((h) => h.toLowerCase());
  return rows
    .filter((r) => Number(r.tds) && r.cells.some(Boolean))   // skips heading-only rows
    .map((r) => Object.fromEntries(r.cells.map((c, i) => [keys[i] || `col${i + 1}`, c])));
}

const DATE_HEADER = /^(\d{4}-?\d{2}|\d{1,2}\/\d{1,2}\/\d{4}|(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.? \d{1,2},? \d{4})/i;

// Vitals tables are often wide. Turn them into one { vital, value, date } object per reading.
function vitalObjects(table) {
  const { headers = [], rows = [] } = table;
  const keys = headers.map((h) => h.toLowerCase());

  // dates across the top, one vital per row
  if (keys.length > 1 && keys.slice(1).every((k) => DATE_HEADER.test(k))) {
    return rows.flatMap(({ cells: [vital, ...values] }) =>
      values.map((value, i) => ({ vital, value, date: headers[i + 1] })).filter((x) => x.value));
  }

  // one date per row, one column per vital
  const d = keys.findIndex((k) => /date|time/.test(k));
  if (d >= 0 && !keys.some((k) => /value|result|vital|description|name/.test(k))) {
    return rows.flatMap(({ cells }) => keys.flatMap((key, i) => {
      if (i === d || !cells[i]) return [];
      const unit = (key.match(/\(([^)]+)\)/) || [])[1];
      return [{ vital: key.replace(/\s*\(.*\)/, ""), value: cells[i], date: cells[d], ...(unit && { unit }) }];
    }));
  }

  return tableObjects(table);
}

const toObjects = (section, read = tableObjects) => (section.tables || []).flatMap(read);

// YYYYMMDD[HHMMSS] -> YYYY-MM-DD
const hl7Date = (v) => (/^\d{8}/.test(v || "") ? `${v.slice(0, 4)}-${v.slice(4, 6)}-${v.slice(6, 8)}` : null);

async function parseCcda(buffer) {
  if (!buffer || buffer.length === 0) throw new Error("The file is empty");
  if (buffer.length > MAX_BYTES) throw new Error("That file is too large (8 MB max)");
  if (/<!DOCTYPE|<!ENTITY/i.test(buffer.toString("utf8"))) throw new Error("This XML file isn't allowed");

  let r;
  try { r = await loadCamaro()(buffer, template); }
  catch { throw new Error("That file isn't valid XML"); }
  if (!Number(r.isCcda)) throw new Error("That XML file isn't a C-CDA document");

  const p = r.patient;
  return {
    patient: {
      name: [p.givenName, p.familyName].filter(Boolean).join(" ") || null,
      birth_date: hl7Date(p.birthDate),
      gender: p.gender || null,
      marital_status: p.maritalStatus || null,
      address: [p.street, p.city, p.state, p.postalCode].filter(Boolean).join(", ") || null,
      telephone: p.telephone ? p.telephone.split(":").pop() : null,
    },
    medications: toObjects(r.medications),
    problems: toObjects(r.problems),
    allergies: toObjects(r.allergies),
    immunizations: toObjects(r.immunizations),
    vitals: toObjects(r.vitals, vitalObjects),
    procedures: toObjects(r.procedures),
    social_history: toObjects(r.social),
  };
}

module.exports = { parseCcda };
