// Approval-document extensions for ordering (AIBOX stage 1, t_9d9e9d56): attachment download and the body's
// item table as JSON. READ ONLY: no write, approve or reject call lives here. Opening a document
// can show as a view on the drafter's side (mark it read), so every tool here needs open=true.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { GroupwareError, request } from "./client.js";
import { clean } from "./read.js";

export const OPEN_WARNING = "미결·수신참조 문서의 본문을 열면 기안자에게 열람(읽음 처리) 흔적이 남을 수 있어 열지 않았습니다. "
  + "열어도 되면 open=true를 넣어 다시 호출하세요. 목록·메타는 approval_list로 볼 수 있습니다.";

// ---- table extraction (pure: HTML in, JSON out)
const FIELDS = {
  item: ["품목", "품명", "품목명", "자재명", "자재", "제품명", "상품명", "품목및규격", "내역", "적요", "description", "item"],
  spec: ["규격", "사양", "모델", "spec"],
  qty: ["수량", "발주수량", "주문수량", "qty", "quantity"],
  unit: ["단위", "unit"],
  unit_price: ["단가", "발주단가", "unitprice", "price"],
  amount: ["금액", "공급가액", "공급가", "합계금액", "총금액", "amount"],
  due: ["납기", "납기일", "납기일자", "납품일", "납품기한", "납품예정일", "입고예정일", "입고일", "요청납기", "duedate", "due"],
  note: ["비고", "특이사항", "note", "remark"],
  vendor: ["거래처", "거래처명", "업체", "업체명", "공급사", "공급업체", "발주처", "vendor"],
};
const LOOKUP = new Map(Object.entries(FIELDS).flatMap(([k, ws]) => ws.map((w) => [w, k])));
// header text varies: spaces inside ("품 목"), units in parentheses ("단가(원)"), a colon, "*" marks
export const normHeader = (s) => String(s ?? "").replace(/\([^)]*\)|\[[^\]]*\]/g, "").replace(/[\s\u00a0:*·.\-_/]+/g, "").toLowerCase();
export const fieldOf = (s) => LOOKUP.get(normHeader(s)) ?? null;

const TOTAL = /^(합계|소계|총계|총합계|계|total|sum)$/i;

export function toNumber(s) {
  const t = String(s ?? "").replace(/[,\s원₩]/g, "");
  return /^-?\d+(\.\d+)?$/.test(t) ? Number(t) : null;
}
// 2026-12-10 / 2026.12.10 / 2026/12/10 / 20261210 / 2026년 12월 10일 -> 2026-12-10
export function toIsoDate(s) {
  const m = /(\d{4})\s*[-./년]\s*(\d{1,2})\s*[-./월]\s*(\d{1,2})|^(\d{4})(\d{2})(\d{2})$/.exec(String(s ?? "").trim());
  if (!m) return null;
  const [y, mo, d] = m[1] ? [m[1], m[2], m[3]] : [m[4], m[5], m[6]];
  return Number(mo) >= 1 && Number(mo) <= 12 && Number(d) >= 1 && Number(d) <= 31
    ? `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}` : null;
}

function rowsOf(tableHtml) {
  return [...tableHtml.matchAll(/<tr\b[\s\S]*?<\/tr\s*>/gi)].map((r) => {
    const cells = [];
    for (const c of r[0].matchAll(/<t([hd])\b([^>]*)>([\s\S]*?)<\/t[hd]\s*>/gi)) {
      const span = Math.min(Number(/colspan\s*=\s*["']?(\d+)/i.exec(c[2])?.[1]) || 1, 20);
      const text = clean(c[3], 500).replace(/\s*\n\s*/g, " ");
      for (let i = 0; i < span; i++) cells.push(text);   // a merged cell keeps the columns aligned
    }
    return cells;
  }).filter((r) => r.some(Boolean));
}

/** The item tables and the labelled fields (납기, 거래처 ...) of an approval body's HTML. Never throws. */
export function extractApprovalTables(html) {
  const tables = [], fields = {};
  const tableHtmls = String(html ?? "").match(/<table\b[\s\S]*?<\/table\s*>/gi) || [];
  for (const th of tableHtmls) {
    const rows = rowsOf(th.replace(/^<table\b[^>]*>/i, ""));   // an outer table's own tag is not a row
    // header = the first row where 2+ cells are known column names (and at least one is the item column)
    const h = rows.findIndex((r) => {
      const ks = r.map(fieldOf).filter(Boolean);
      return new Set(ks).size >= 2 && (ks.includes("item") || ks.includes("qty"));
    });
    if (h >= 0) {
      const cols = rows[h].map(fieldOf);
      const items = [];
      for (const r of rows.slice(h + 1)) {
        if (r.some((c) => TOTAL.test(c.replace(/\s/g, ""))) && !r.some((c, i) => cols[i] === "item" && c && !TOTAL.test(c.replace(/\s/g, "")))) continue;
        const o = { raw: {} };
        r.forEach((c, i) => {
          const k = cols[i];
          if (!k || !c || Object.hasOwn(o, k)) return;
          o[k] = c;
          o.raw[k] = c;
          if (["qty", "unit_price", "amount"].includes(k)) o[k] = toNumber(c) ?? c;
          if (k === "due") o.due_iso = toIsoDate(c);
        });
        delete o.raw;
        if (o.item || o.qty) items.push(o);
      }
      if (items.length) tables.push({ headers: rows[h], columns: cols, items });
      continue;
    }
    // label/value table: 납기 | 2026-12-10 | 거래처 | (주)가나다 (th/td pairs side by side)
    for (const r of rows) {
      for (let i = 0; i + 1 < r.length; i++) {
        const k = fieldOf(r[i]);
        if (k && !fieldOf(r[i + 1]) && r[i + 1] && !Object.hasOwn(fields, k)) {
          fields[k] = r[i + 1];
          if (k === "due") fields.due_iso = toIsoDate(r[i + 1]);
        }
      }
    }
  }
  return { tables, fields };
}

export function parseApprovalBody(html) {
  try {
    const { tables, fields } = extractApprovalTables(html);
    if (tables.length) return { ok: true, items: tables.flatMap((t) => t.items), tables: tables.length, fields };
    return { ok: false, reason: "품목 표를 찾지 못했습니다(헤더 인식 실패 또는 표 없음). 원문을 돌려줍니다.", fields, raw_text: clean(html, 20000) };
  } catch (e) {
    return { ok: false, reason: `추출 중 오류: ${e.message}. 원문을 돌려줍니다.`, raw_text: clean(html, 20000) };
  }
}

// ---- viewer fetch (same reply as approval_read; only the raw HTML kept)
async function viewer(session, { doc_id, form_id }, fetch) {
  const data = (await request(session, "/eap/eap111A04", { doc_id: String(doc_id), form_id: String(form_id), bindType: "P",
    doc_auth: "0", mode: "", approkey: "", spApprokey: "", docToken: "" }, { fetch })) || {};
  if (!data.docTitle && !(data.line || []).length) {
    throw new GroupwareError(`결재 문서(doc_id ${doc_id}, form_id ${form_id})를 찾을 수 없습니다. approval_list의 doc_id·form_id를 넣어 주세요.`);
  }
  return data;
}

export async function fetchApprovalItems(session, { doc_id, form_id, open = false } = {}, { fetch } = {}) {
  if (open !== true) return { opened: false, message: OPEN_WARNING };
  const data = await viewer(session, { doc_id, form_id }, fetch);
  return { opened: true, title: data.docTitle || "", drafter: data.empName || "", ...parseApprovalBody(data.docContents) };
}

// ---- attachments
// UNVERIFIED against a live groupware (no real-account call was allowed for this card): the viewer's attachment
// list field names and the download path are guesses, kept in one place. Confirm once with the CEO's
// account (open=true on a document already read) and fix here; tests pin the current guess.
export const ATTACH_LIST_KEYS = ["attachList", "attachFileList", "fileList", "files", "attach_list"];
export const DOWNLOAD_PATH = process.env.AMARANTH10_APPROVAL_DOWNLOAD_PATH || "/eap/eap111A09";
const pick = (o, ...ks) => ks.map((k) => o?.[k]).find((v) => v !== undefined && v !== null && v !== "");

export async function fetchApprovalFiles(session, { doc_id, form_id, open = false } = {}, { fetch } = {}) {
  if (open !== true) return { opened: false, message: OPEN_WARNING };
  const data = await viewer(session, { doc_id, form_id }, fetch);
  const list = ATTACH_LIST_KEYS.map((k) => data[k]).find(Array.isArray) || [];
  const files = list.map((f) => ({
    file_id: String(pick(f, "file_id", "fileId", "fileSeq", "file_seq", "uid") ?? ""),
    name: String(pick(f, "file_nm", "fileName", "fileNm", "name", "orgFileName") ?? ""),
    size: pick(f, "file_size", "fileSize", "size") ?? null,
  }));
  const out = { opened: true, count: data.attachCnt ?? files.length, files };
  if (Number(data.attachCnt) > 0 && !files.length) out.warning = "첨부가 있다고 하나 목록 필드를 읽지 못했습니다(미검증 응답 형식). 그룹웨어에서 확인해 주세요.";
  return out;
}

export async function downloadApprovalFile(session, { doc_id, form_id, file_id, open = false } = {}, { fetch } = {}) {
  if (open !== true) return { opened: false, message: OPEN_WARNING };
  const { bytes, disposition } = await request(session, DOWNLOAD_PATH, { doc_id: String(doc_id), form_id: String(form_id),
    file_id: String(file_id) }, { fetch, file: true }) || {};
  if (!Buffer.isBuffer(bytes)) throw new GroupwareError(`첨부(file_id ${file_id})를 받지 못했습니다. approval_files의 file_id인지 확인해 주세요.`);
  let name = String(file_id);
  try {
    name = decodeURIComponent(/filename\*=UTF-8''([^;]+)/i.exec(disposition)?.[1] ?? "") || name;
  } catch {}
  const safe = name.replace(/[\\/\0]/g, "_");
  const path = join(mkdtempSync(join(tmpdir(), "amaranth10-approval-")), [".", ".."].includes(safe) ? String(file_id) : safe);
  writeFileSync(path, bytes);
  return { name, size: bytes.length, saved_to: path };
}
