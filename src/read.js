// The reads: each fetchX(session, args, {fetch}) takes the tool's parameters by their names and
// returns the objects the tool answers with.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { GroupwareError, request } from "./client.js";

// ---- HTML to text. Other people's HTML is only reduced to text, never followed. Every pattern is
// linear: a tag match cannot run past the next "<", so hostile mail cannot stall the scan.
const BREAK = /^(br|p|div|li|tr|td|th|table|ul|ol|blockquote|h[1-6])$/i;
const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0", middot: "·", bull: "•",
  hellip: "…", ndash: "–", mdash: "—", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", laquo: "«", raquo: "»",
  copy: "©", reg: "®", trade: "™", deg: "°", plusmn: "±", times: "×", divide: "÷", euro: "€", yen: "¥", pound: "£",
  cent: "¢", sect: "§", para: "¶", larr: "←", rarr: "→", uarr: "↑", darr: "↓", zwnj: "\u200c", zwj: "\u200d",
  shy: "\u00ad", ensp: "\u2002", emsp: "\u2003", thinsp: "\u2009" };
const unescape = (s) => s.replace(/&(?:#(\d+)|#x([\da-f]+)|([a-z][a-z\d]*));/gi, (m, dec, hex, name) => {
  if (name) return Object.hasOwn(ENTITIES, name) ? ENTITIES[name] : m;
  const n = dec ? Number(dec) : parseInt(hex, 16);
  return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "\ufffd";
});

export function clean(text, limit = 4000) {
  const s = unescape(String(text ?? "")
    .replace(/<!--[\s\S]*?(?:-->|$)/g, "")
    .replace(/<(script|style|title)\b[\s\S]*?(?:<\/\1\s*>|$)/gi, "")   // unclosed: the rest is inside
    .replace(/<\/?([a-z][^\s/<>]*)(?:[\s/][^<>]*)?>|<[!?/][^<>]*>/gi, (_, tag) => (BREAK.test(tag) ? "\n" : "")))
    .replace(/[\u200b-\u200d\u2060\ufeff]/g, "")   // preview padding
    .split("\n").map((l) => l.trim()).filter(Boolean).join("\n");
  return s.length > limit ? `${s.slice(0, limit)} …(생략)` : s;
}

// ---- small helpers
export function fmtStamp(s) {
  const d = String(s ?? "").replace(/\D/g, "");
  return d.length < 12 ? "" : `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)} ${d.slice(8, 10)}:${d.slice(10, 12)}`;
}
export const fmtDate = (ymd) => {
  const d = String(ymd ?? "").replace(/\D/g, "");
  return d.length >= 8 ? `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}` : "";
};
const pad = (n) => String(n).padStart(2, "0");
export const ymdOf = (d) => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;   // local time
// an unpadded month or day passes; a day the month does not have does not
const realDay = ([, y, mo, d]) => mo >= 1 && mo <= 12 && d >= 1 && d <= new Date(Date.UTC(y, mo, 0)).getUTCDate();
export function toApiDay(s) {
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(String(s));
  if (!m || !realDay(m)) throw new Error(`날짜 '${s}'은(는) 'YYYY-MM-DD' 형식이어야 합니다.`);
  return m[1] + pad(m[2]) + pad(m[3]);
}
export function parseLocal(s) {
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})\s+(\d{1,2}):(\d{1,2})$/.exec(String(s));
  if (!m || !realDay(m) || m[4] > 23 || m[5] > 59) throw new Error(`시각 '${s}'은(는) 'YYYY-MM-DD HH:MM' 형식이어야 합니다.`);
  const date = new Date(2000, m[2] - 1, m[3], m[4], m[5]);
  date.setFullYear(m[1]);   // a two-digit year would land in the 1900s
  return date;
}
export function toApiDt(s) {
  const d = parseLocal(s);
  return `${ymdOf(d)}${pad(d.getHours())}${pad(d.getMinutes())}`;
}
// YYYYMMDD strings compare as dates; a reversed range would quietly answer for some other period
function inOrder(first, last) {
  if (first && last && first > last) {
    throw new GroupwareError(`시작일(${fmtDate(first)})이 종료일(${fmtDate(last)})보다 늦습니다.`);
  }
  return [first, last];
}
// "-", "----", "" and null are the API's empty counts and read as 0; so does anything not a number
export const num = (v) => (typeof v === "object" ? 0 : Number(v) || 0);
const blank = (v) => !v || (typeof v === "object" && !Object.keys(v).length);

// ---- alerts
export async function fetchAlerts(session, { count = 20 } = {}, { fetch } = {}) {
  const { groupSeq, empSeq } = session.user;
  const data = (await request(session, "/event/event02A01", {
    header: { groupSeq, empSeq },
    body: { reqType: "2", reqSubType: "N", pageSize: String(count), newYn: "N", mentionYn: "N",
      langCode: "kr", eventType: "", searchType: "received", timeStamp: Date.now() },
  }, { fetch })) || {};
  return [...(data.specialAlertList || []), ...(data.alertList || [])].map((a) => {
    const msg = a.message || {};
    return { id: a.alertId ?? null, title: msg.alertTitle || "", content: clean(msg.alertContent),
      time: fmtStamp(a.createDate), unread: !/^\d{14}/.test(String(a.readDate || "")) };
  });
}

// ---- mail
async function mailBoxes(session, fetch) {
  return ((await request(session, "/mail/mail000A01", {}, { fetch })) || {}).mailboxList || [];
}

export async function fetchMailFolders(session, _args = {}, { fetch } = {}) {
  return (await mailBoxes(session, fetch)).map((b) => ({ name: b.name || "",
    unread: Number(b.unseen || 0), total: Number(b.exists || 0) }));   // counts arrive as strings
}

export async function fetchMailList(session, { box = "INBOX", count = 20, unread_only = false, page = 1,
  query = "", flagged_only = false, with_attachments = false, to_me_only = false } = {}, { fetch } = {}) {
  const everything = box.toUpperCase() === "ALL";
  let boxName = "ALLBOX", seq = "0";
  if (!everything) {   // folder ids differ per user, so look them up by name
    const boxes = await mailBoxes(session, fetch);
    const match = boxes.find((b) => String(b.name).toLowerCase() === box.toLowerCase());
    if (!match) {
      throw new GroupwareError(`메일함 '${box}'이(가) 없습니다. 쓸 수 있는 값: ALL, ${boxes.map((b) => b.name).join(", ")}`);
    }
    [boxName, seq] = [match.name, String(match.mboxSeq)];
  }
  // mail003A01 lists one folder, mail003A02 lists all mail, mail003A03 searches inside the folder
  const code = query ? "mail003A03" : everything ? "mail003A02" : "mail003A01";
  const body = { boxName, mboxSeq: seq, mainApiCode: code, page, pageSize: count, sort: "rfc822date",
    sortType: "desc", listType: "", showType: "", seen: false };
  const flags = { seen: unread_only, flag: flagged_only, attach: with_attachments, toMe: to_me_only };
  for (const [k, on] of Object.entries(flags)) if (on) body[k] = "true";   // list filters, not state changes
  if (query) Object.assign(body, { search: query, type: "all" });
  const data = await request(session, `/mail/${code}`, body, { fetch });
  return ((data || {}).Records || []).map((m) => ({
    muid: m.muid ?? null,
    box: m.boxName || "",   // the mail's own folder, even in the all-mail list: mail_mark and mail_delete need it
    from: m.fromAddrName || m.fromAddrEmail || "",
    subject: m.subject || "",
    date: fmtStamp(m.tooltipDate),   // rfc822date is display-only: "10-15 04:19"
    unread: ["0", "n", "false"].includes(String(m.seen).toLowerCase()),
    has_attachment: String(m.attach).toLowerCase() === "true",
  }));
}

export async function fetchMail(session, { muid } = {}, { fetch } = {}) {
  // opening an unread mail marks it read on the server (live-checked 2026-10-16)
  const data = (await request(session, "/mail/mail002A01", { uid: String(muid) }, { fetch })) || {};
  const head = data.decodeMime || {}, mime = data.mime || {};
  return {
    // the header fields arrive HTML-escaped: "이름 &lt;a@b.com&gt;"
    ...Object.fromEntries(["subject", "from", "to", "cc"].map((k) => [k, unescape(head[k] || "")])),
    date: head.date || "",
    body: clean(mime.body?.plain || mime.body?.html),   // HTML-only mails have no plain part
    attachments: (mime.fileList || []).map((f) => {
      const name = f.originalFileName || "", ext = f.fileExtsn || "";
      return ext && !name.toLowerCase().endsWith(`.${ext.toLowerCase()}`) ? `${name}.${ext}` : name;
    }),
  };
}

export async function collectMailCorrespondence(session, { person, start = null, end = null,
  include_unread = false, limit = 20 } = {}, { fetch } = {}) {
  person = person.trim();
  if ([...person].length < 2) {   // one letter matches nearly every mail, and include_unread would open them
    throw new GroupwareError("person은 이름이나 이메일 일부로 2자 이상 넣어 주세요.");
  }
  if (!(limit >= 1 && limit <= 50)) throw new GroupwareError("limit은 1~50 사이여야 합니다.");   // a negative limit would open everything
  const [first, last] = inOrder(start ? toApiDay(start) : "", end ? toApiDay(end) : "");
  const lo = first ? fmtDate(first) : "", hi = last ? fmtDate(last) : "9999-12-31";
  // ponytail: the first search page only (50 rows); older mail with this person can be missed
  const rows = await fetchMailList(session, { box: "ALL", count: 50, query: person }, { fetch });
  const picked = rows.filter((m) => lo <= m.date.slice(0, 10) && m.date.slice(0, 10) <= hi
    && (include_unread || !m.unread));
  const needle = person.toLowerCase(), found = [];
  for (const m of picked.slice(0, limit)) {
    // the headers prove the person is on the mail; opening an unread one marks it read
    const head = await fetchMail(session, { muid: m.muid }, { fetch });
    if ([head.from, head.to, head.cc].join("\n").toLowerCase().includes(needle)) found.push(m);
  }
  return found.sort((a, b) => (a.date > b.date) - (a.date < b.date));
}

// ---- boards
export async function fetchBoardList(session, _args = {}, { fetch } = {}) {
  const data = await request(session, "/board/APIHandler/getBoardListForPortlet", {}, { fetch });
  // portlet pseudo-boards (최근공지글 등) have no cat_seq_no and can't be listed: drop them
  return ((data || {}).boardDirList || []).filter((b) => b.cat_seq_no).map((b) => ({
    board_id: b.cat_seq_no,   // the board identifier ViewBoardArtList's boardNo takes
    name: b.dir_nm_lang || b.dir_nm || "",
    level: b.dir_lvl ?? null,
  }));
}

const BOARD_FIELDS = { title: "searchTitle", author: "searchNick", body: "searchDesc", all: "searchTotal" };

export async function fetchBoardPosts(session, { board_id, page = 1, count = 20, query = "",
  field = "title" } = {}, { fetch } = {}) {
  const body = { boardNo: String(board_id), page, pageSize: String(count), sort: "write_date", sortType: "desc" };
  if (query) body[BOARD_FIELDS[field]] = query;
  const data = await request(session, "/board/APIHandler/ViewBoardArtList", body, { fetch });
  return ((data || {}).articleList || []).map((a) => ({
    art_seq_no: a.art_seq_no ?? null,
    title: a.art_title || "",
    author: a.mbr_nick || "",
    date: fmtStamp(a.write_date_origin || a.write_date),   // list write_date is date-only
    unread: String(a.art_read_yn) !== "Y",
    comments: num(a.comment_cnt),   // a string ("1"), or null for none
    notice: String(a.notice_yn) === "Y",
  }));
}

export async function searchBoardPosts(session, { query, field = "title", board_id = null, count = 20 } = {},
  { fetch } = {}) {
  query = query.trim();
  if (!query) throw new GroupwareError("검색어가 비어 있습니다.");
  if (!Object.hasOwn(BOARD_FIELDS, field)) throw new GroupwareError(`field는 ${Object.keys(BOARD_FIELDS).join(", ")} 중 하나여야 합니다.`);
  let boards = await fetchBoardList(session, {}, { fetch });
  if (board_id != null) {
    boards = boards.filter((b) => String(b.board_id) === String(board_id));
    if (!boards.length) throw new GroupwareError(`게시판 ${board_id}을(를) 찾을 수 없습니다.`);
  }
  const hits = [];
  // ponytail: one request per board (7 today); the upstream all-board search sees only 3 notices
  for (const b of boards) {
    const posts = await fetchBoardPosts(session, { board_id: b.board_id, page: 1, count, query, field }, { fetch });
    hits.push(...posts.map((p) => ({ ...p, board: b.name })));
  }
  return hits.sort((a, b) => (b.date > a.date) - (b.date < a.date)).slice(0, count);
}

export async function fetchBoardPost(session, { art_seq_no } = {}, { fetch } = {}) {
  const data = (await request(session, "/board/APIHandler/ViewPost", {
    art_seq_no: String(art_seq_no), adminPage: "N", externalYn: "N", menuCode: "UFA", pageCode: "UFA1000",
    moduleCode: "UF", presentPassword: "", isPrint: "N", searchParams: null,
  }, { fetch })) || {};
  const art = data.art || {};
  // ViewPost goes out with an empty password: never pass on a post the UI would gate
  if ((data.view_perm_yn != null && data.view_perm_yn !== "Y") || art.art_password || art.del_yn === "Y") {
    throw new GroupwareError("열람 권한이 없거나 비밀번호가 걸린(또는 삭제된) 글입니다.");
  }
  // comments live in the groupware's shared comment store, not in ViewPost
  const talk = (await request(session, "/gw/api/gw026A03", { moduleGbnCode: "board", moduleSeq: String(art_seq_no),
    commentType: "", commentSeq: "", sort: "A", searchWay: "D", pageSize: 1000 }, { fetch })) || {};
  return {
    title: art.art_title || "",
    author: art.mbr_nick || "",
    date: fmtStamp(art.write_date),
    body: clean(art.art_content || art.contents_text || art.contents),
    comments: (talk.commentList || []).filter((c) => c.useYn !== "N").map((c) => ({ author: c.empName || "",
      date: fmtStamp(c.createDate), text: c.commentPassword ? "(비밀 댓글)" : clean(c.contents) })),
  };
}

// ---- leave
export function erp(session) {
  // the HR APIs key on the ERP company and employee codes; a guessed company code would
  // quietly read the wrong records, so a session without them is an error
  const { erpCoCd, erpEmpCd } = session.user || {};
  if (!erpCoCd || !erpEmpCd) throw new GroupwareError("세션에 ERP 사번/회사 코드가 없습니다. 다시 로그인해 주세요.");
  return [erpCoCd, erpEmpCd];
}

export async function fetchLeaveBalance(session, _args = {}, { fetch, now = () => new Date() } = {}) {
  const [coCd, empCd] = erp(session);
  const today = ymdOf(now());
  const data = await request(session, "/human/common/annualleave/getAnnualLeaveInfoOfEmployee",
    { coCd, empCd, startDate: today, endDate: today, startTm: "0000", endTm: "0000" }, { fetch });
  if (blank(data)) throw new GroupwareError("연차 정보를 받지 못했습니다.");
  const detail = data.annualLeaveDetail || {};
  const bucket = (prefix) => {
    const [total, used, pending] = ["Total", "Used", "Progress"].map((k) => num(detail[`${prefix}${k}Cnt`]));
    return { total, used, pending, remaining: total - used - pending };
  };
  return { year: data.year ?? null, total: num(data.totalCnt), used: num(data.usedCnt),
    remaining: num(data.unusedCnt), pending: num(data.progressCnt), basic: bucket("basic"),
    compensation: bucket("compensation"), substitute: bucket("substitute") };
}

// the web client's names for APPRO_STATE; an unknown state passes through
const LEAVE_STATUS = { "-3": "문서삭제", "-1": "반려취소", 0: "결재진행", 1: "결재완료", 2: "상신대기", 3: "보류", 4: "결재반려",
  5: "임시보관" };
export const leaveStatus = (r) => r.approStateNm || LEAVE_STATUS[r.approState] || r.approState || "";

/** The employee's own attendance applications whose days fall in first..last (YYYYMMDD), one row per stretch. */
export async function leaveRows(session, first, last, { fetch } = {}) {
  const [coCd, empCd] = erp(session);
  // live 2026-10-28: "" listed 결재완료 only; the web calendar asks "0,1,4,5", and 2 adds 상신대기
  const rows = await request(session, "/human/attendapplication/at00001",
    { employeeList: [{ coCd, empCd }], startDate: first, endDate: last, approState: "0,1,2,4,5", linkKey: "" }, { fetch });
  return Array.isArray(rows) ? rows : [];
}

export async function fetchLeaveRequests(session, { start = null, end = null } = {}, { fetch, now = () => new Date() } = {}) {
  const year = now().getFullYear();
  const [first, last] = inOrder(start ? toApiDay(start) : `${year}0101`, end ? toApiDay(end) : `${year}1231`);
  const rows = await leaveRows(session, first, last, { fetch });
  // allowlist: linkKey and approKey are the HR system's internal keys and stay here
  return rows.map((r) => ({
    id: `${r.appDt}-${r.appSq}`,   // the application, for leave_cancel; its stretches share it
    type: r.atItemNm || r.atCdNm || "",
    start: fmtDate(r.startDt),
    end: fmtDate(r.endDt),
    days: num(r.ycUseCnt),   // annual leave used: 0 for other leave and trips, however long
    hours: num(r.appTm) / 60,   // the time applied for, in minutes: what a part day keeps
    time: /^\d{4}$/.test(r.startTm) && /^\d{4}$/.test(r.endTm)
      ? `${r.startTm.slice(0, 2)}:${r.startTm.slice(2)}~${r.endTm.slice(0, 2)}:${r.endTm.slice(2)}` : "",
    reason: r.appRmkDc || "",
    status: leaveStatus(r),
    doc_id: r.idDoc ?? null,   // an e-approval document id, for approval_read
    canceled: String(r.reportCancYn) === "Y",
  }));
}

// ---- people
export const companyInfo = (session) => {
  const u = session.user || {};
  return { compSeq: u.compSeq ?? null, groupSeq: u.groupSeq ?? null, deptSeq: u.deptSeq || "",
    emailAddr: u.emailAddr || "", emailDomain: u.emailDomain || "" };
};

async function people(session, name, fetch) {
  const rows = await request(session, "/gw/APIHandler/gw102A04", { searchText: name, orgGubunList: ["U"] }, { fetch });
  return Array.isArray(rows) ? rows : [];
}

// allowlist: the org APIs also return login ids, org keys and paths, and gw102A02 adds
// birthdays, phones, home addresses and private mail; none of it leaves here
const publicPerson = (p) => ({ name: p.empName || "", department: p.deptName || "",
  position: p.positionName || "", duty: p.dutyName || "" });

export async function searchPeople(session, { name } = {}, { fetch } = {}) {
  name = name.trim();
  if ([...name].length < 2) throw new GroupwareError("이름은 2자 이상으로 검색해 주세요.");   // one letter lists nearly everyone
  return (await people(session, name, fetch)).slice(0, 20).map(publicPerson);
}

export async function fetchDeptMembers(session, { dept = null } = {}, { fetch } = {}) {
  dept = String(dept ?? "").trim();
  if (dept && !/^0*[1-9][0-9]*$/.test(dept)) throw new GroupwareError("dept는 부서 ID(숫자)입니다. 내 부서는 dept를 비워 두세요.");
  const deptSeq = dept || String(session.user?.deptSeq || "");
  if (!deptSeq) throw new GroupwareError("세션에 부서 정보가 없습니다. 다시 로그인해 주세요.");   // an empty selectedId must never stand for "every department"
  const rows = await request(session, "/gw/APIHandler/gw102A02",
    { orderText: "", selectedId: deptSeq, orgGubun: "d", popupType: "main", selectedType: "tree", searchDiv: "all",
      searchText: "", isBdayOption: "0", isJoinDayOption: "0", isOrganizationDisplayOption: "5|0|1|3|",
      isGridListDisplayOption: "0", isLoginIdOption: "0" }, { fetch });
  // the display flags do not hold back birthdays or login ids (seen live), so the allowlist is the only filter
  return (Array.isArray(rows) ? rows : []).filter((p) => p.orgGubun === "u").map(publicPerson);
}

export async function resolveAttendees(session, entries, { fetch } = {}) {
  // each "이름" or "이름 부서" pinned to one person before anything is written; a person named twice, once
  const out = [];
  for (const entry of entries || []) {
    const [name, ...rest] = entry.trim().split(" "), hint = rest.join(" ").trim().toLowerCase();
    const found = (await people(session, name, fetch)).filter((p) => p.empName === name);
    const picked = found.filter((p) => String(p.deptName ?? "").toLowerCase().includes(hint));
    if (!found.length) throw new GroupwareError(`참석자 '${entry}'을(를) 찾지 못했습니다.`);
    if (picked.length !== 1) {
      const list = found.map((p) => `${p.empName} (${p.deptName}/${p.positionName})`).join(", ");
      throw new GroupwareError(`참석자 '${entry}'을(를) 한 명으로 정하지 못했습니다. 후보: ${list}. '이름 부서'로 지정해 주세요.`);
    }
    if (out.every((q) => String(picked[0].empSeq) !== String(q.empSeq))) out.push(picked[0]);
  }
  return out;
}

// ---- resources
// an empty or missing reply is no rows, but one that is not a dict holding a list of dicts is an
// error, never an empty listing (a write's read-back must not read it as "gone")
const isDict = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
function rowsOf(data, key, path) {
  const rows = isDict(data) ? data[key] : data;
  if (blank(rows)) return [];
  if (isDict(data) && Array.isArray(rows) && rows.every(isDict)) return rows;
  throw new GroupwareError(`${path}: unexpected response`);
}

// {startDate, endDate} for the resource APIs, in order
const dayRange = (start, end) => {
  const [startDate, endDate] = inOrder(toApiDay(start), toApiDay(end));
  return { startDate, endDate };
};
// the resource module's own labels (/modules/schres); an unknown code passes through as it comes
const RES_STATUS = { RC: "예약완료", RE: "승인요청", CO: "승인완료", RJ: "반려", CA: "취소", CR: "승인취소", AC: "자동취소" };
const resStatus = (code) => RES_STATUS[code] ?? code ?? null;

export async function fetchResources(session, { search = "" } = {}, { fetch } = {}) {
  const data = await request(session, "/schres/rs121A01",
    { companyInfo: companyInfo(session), searchText: search, langCode: "kr" }, { fetch });
  const rows = rowsOf(data, "resultList", "/schres/rs121A01").map((r) => ({
    res_seq: r.resSeq ?? null,
    name: r.resName || "",
    category: r.attrName || "",
    approval_required: String(r.apprYn) === "Y",
  }));
  // the API takes searchText and ignores it (live 2026-10-27): filter here
  const needle = String(search).trim().toLowerCase();
  return needle ? rows.filter((r) => `${r.name} ${r.category}`.toLowerCase().includes(needle)) : rows;
}

export async function scheduleRows(session, start, end, resSeqs, fetch) {
  const data = await request(session, "/schres/rs121A05",
    { companyInfo: companyInfo(session), langCode: "kr", ...dayRange(start, end),
      resList: resSeqs.map((resSeq) => ({ resSeq })), statusType: ["10", "20"], statusCode: "", sechText: "",
      resUserName: "", menuAuth: "USER" }, { fetch });
  return rowsOf(data, "resultList", "/schres/rs121A05");
}

export async function fetchResourceSchedule(session, { start, end, res_seqs = null } = {}, { fetch } = {}) {
  dayRange(start, end);   // bad or reversed dates fail before any request
  const known = (await fetchResources(session, {}, { fetch })).map((r) => r.res_seq);
  res_seqs ??= known;
  const unknown = res_seqs.filter((s) => !known.some((k) => String(k) === String(s)));
  // an unknown id would be left out silently and read as "no bookings"
  if (unknown.length) throw new GroupwareError(`자원 ${unknown.join(", ")}을(를) 찾을 수 없습니다. resource_list의 res_seq를 넣어 주세요.`);
  return (await scheduleRows(session, start, end, res_seqs, fetch)).map((r) => ({
    res_name: r.resName || "",
    title: r.reqText || "",
    start: fmtStamp(r.resStartDate),
    end: fmtStamp(r.resEndDate),
    booker: r.empName || "",
    status: resStatus(r.statusCode),
  }));
}

export async function fetchMyReservations(session, { start, end } = {}, { fetch } = {}) {
  const data = await request(session, "/schres/rs121A08",
    { companyInfo: companyInfo(session), menuAuth: "USER", attrSeq: "A", ...dayRange(start, end),
      statusCode: "", sechText: "", pageNum: 1, pageSize: 100, myResYn: "Y", langCode: "kr" },
    { fetch });
  // ponytail: first 100 only; add paging if one range ever holds more of your own bookings
  return rowsOf(data, "resourceSearchList", "/schres/rs121A08").filter((r) => String(r.statusCode) !== "CA").map((r) => ({
    res_seq: r.resSeq ?? null,
    resource: r.resName || "",
    title: r.reqText || "",
    start: fmtStamp(r.startDate),
    end: fmtStamp(r.endDate),
    status: resStatus(r.statusCode),
  }));
}

// ---- schedules
export async function calendars(session, { fetch } = {}) {
  const data = await request(session, "/schres/sc111A02",
    { companyInfo: companyInfo(session), langCode: "kr", calType: "" }, { fetch });
  return rowsOf(data, "resultList", "/schres/sc111A02");
}

// taken: subscribed calendars (sc111A15); calType A goes in acalList, the rest in tcalList
export async function calendarRows(session, first, last, cals, mineOnly = false, { fetch, taken = [] } = {}) {
  const seqs = (attend) => taken.filter((c) => (c.calType === "A") === attend).map((c) => String(c.tcalSeq));
  const data = await request(session, "/schres/sc111A03",
    { companyInfo: companyInfo(session), startDate: first, endDate: last, mySchYn: mineOnly ? "Y" : "N",
      calList: cals.map((c) => ({ mcalSeq: String(c.mcalSeq), calType: c.calType ?? null,
        adminYn: c.adminYn || "N", color: c.calColor || "#748FFC" })),
      tcalList: seqs(false), acalList: seqs(true), searchEmpSeq: "", excelYn: null, abUID: "", sortDate: "Y", langCode: "kr" },
    { fetch });
  return rowsOf(data, "resultList", "/schres/sc111A03");
}

export async function fetchSchedule(session, { start, end, mine_only = false } = {}, { fetch } = {}) {
  const [first, last] = inOrder(toApiDay(start), toApiDay(end));   // bad or reversed dates fail before any request
  const shown = (await calendars(session, { fetch })).filter((c) => c.displayYn !== "N");
  // the attendance calendar (calType A) is a subscription filled from leave and trip requests, not in sc111A02 (live 2026-10-28)
  const taken = rowsOf(await request(session, "/schres/sc111A15", { companyInfo: companyInfo(session),
    deptSeq: session.user.deptSeq, empSeq: session.user.empSeq, langCode: "kr" }, { fetch }), "takeCalList", "/schres/sc111A15")
    .filter((c) => c.takeYn === "Y" && c.displayYn !== "N");
  const rows = await calendarRows(session, first, last, shown, mine_only, { fetch, taken });
  if (rows.length > 200) {   // every calendar over a long range would flood the model's context
    throw new GroupwareError(`일정이 ${rows.length}건이라 너무 많습니다. 기간을 줄이거나 mine_only=true로 다시 요청해 주세요.`);
  }
  return rows.map((r) => ({
    sch_seq: r.schSeq ?? null,   // what schedule_update and schedule_delete take
    title: r.schTitle || "",
    start: fmtStamp(r.startDate),
    end: fmtStamp(r.endDate),
    all_day: String(r.alldayYn) === "Y",
    place: r.schPlace || "",
    calendar: r.calTitle || "",
    creator: r.createName || "",
    participants: r.partName || "",
    memo: clean(r.contents, 300),
  }));
}

// ---- approvals
// per box: path, pageCode, periodPicker, eaBoxId, menuNo, response container (all listed live 2026-10-16)
const APPROVAL_BOXES = {
  submitted: ["/eap/eap107A04", "UBA1010", "REP_DT", "1000300", "1000400", "list"],
  draft: ["/eap/eap107A06", "UBA1020", "REP_DT", "1000300", "1000500", "list"],
  pending: ["/eap/eap105A04", "UBA2020", "ARRIVED_DT", "1000900", "1001000", "map"],
  reference: ["/eap/eap105A04", "UBA2040", "ARRIVED_DT", "1000900", "1001200", "map"],   // 수신참조문서 (gw999A03, live 2026-11-03)
  approved: ["/eap/eap105A04", "UBA2030", "ARRIVED_DT", "1000900", "1001100", "map"],    // 기결함, 내가 결재한 문서 (live 2026-11-08)
  completed: ["/eap/eap107A04", "UBA1010", "REP_DT", "1000300", "1000400", "list", ["90"]],   // 상신 문서 중 종결
};
const DOC_STATUS = { 10: "임시보관", 20: "상신", 90: "종결" };

export async function fetchApprovals(session, { box = "submitted", start = null, end = null, page = 1, count = 20 } = {},
  { fetch, now = () => new Date() } = {}) {
  if (!Object.hasOwn(APPROVAL_BOXES, box)) throw new GroupwareError(`box는 ${Object.keys(APPROVAL_BOXES).join(", ")} 중 하나여야 합니다.`);
  const [path, pageCode, picker, boxId, menuNo, shape, docSts = []] = APPROVAL_BOXES[box];
  const year = now().getFullYear();
  const [first, last] = inOrder(start ? toApiDay(start) : `${year}0101`, end ? toApiDay(end) : `${year}1231`);
  const data = await request(session, path, {
    fDocSts: docSts, page: String(page), pageSize: String(count), eaBoxId: boxId, nMenuID: menuNo, sfrDt: first,
    stoDt: last, sFormId: ["0"], periodPicker: picker, sortField: picker, sortType: "DESC", docContentsData: {},
    item: {}, useElasticSearch: true, useElasticSearch_new: true, pageCode, upperMenuNo: boxId, menuNo }, { fetch });
  const rows = (data?.[shape]?.list || []).filter((d) => !docSts.length || docSts.includes(String(d.DOC_STS)));
  return rows.map((d) => ({
    doc_id: d.DOC_ID ?? null,
    form_id: d.FORM_ID ?? null,
    title: d.DOC_TITLE || "",
    form: d.FORM_NM || "",
    status: d.DOC_STSNM || (DOC_STATUS[d.DOC_STS] ?? d.DOC_STS ?? null),
    doc_no: d.DOC_NO || "",
    drafter: d.CREATED_NM || "",
    dept: d.DEPT_NM || "",
    created: fmtStamp(d.CREATED_DT),
    finished: fmtStamp(d.END_DT),
    attachments: d.FILE_CNT ?? null,
  }));
}

// the viewer (popup UBAP002). eap110A03 is the drafting form: on someone else's document it answers the
// reader's own default line (live 2026-11-03), so a 수신참조 document read wrong there.
export async function fetchApproval(session, { doc_id, form_id } = {}, { fetch } = {}) {
  const data = (await request(session, "/eap/eap111A04", { doc_id: String(doc_id), form_id: String(form_id), bindType: "P",
    doc_auth: "0", mode: "", approkey: "", spApprokey: "", docToken: "" }, { fetch })) || {};
  const title = data.docTitle || "", line = data.line || [];
  // an unknown or forbidden id is an error code; a reply with neither title nor line is no document either
  if (!title && !line.length) {
    throw new GroupwareError(`결재 문서(doc_id ${doc_id}, form_id ${form_id})를 찾을 수 없습니다. approval_list의 doc_id·form_id를 넣어 주세요.`);
  }
  return {
    title,
    status: data.docStsName || (DOC_STATUS[data.docSts] ?? data.docSts ?? null),
    drafter: data.empName || "",
    dept: data.deptName || "",
    form: data.formName || "",
    // work_order is 1 on every step; doc_line_m_seq gives the order
    approval_line: line.map((s) => ({
      order: s.doc_line_m_seq ?? null,
      step: s.act_nm || "",
      name: s.user_nm || "",
      duty: s.duty_nm || "",
      dept: s.dept_nm || "",
    })),
    attachments: data.attachCnt ?? null,
    attachment_files: (Array.isArray(data.fileList) ? data.fileList : []).map((f) => ({
      name: `${f.fileNm || f.dispFileNm || ""}${f.fileExtsn ? `.${f.fileExtsn}` : ""}`, size: f.fileSize ?? null })),
    // contents is the whole form with its sign table; docContents is the body
    body: clean(data.docContents),
  };
}

// ---- drive (OneChamber, /ecm). With no folder: my drive (MY_ROOT) and the company's (CO_ROOT, 전사문서함);
// a search runs below each, since an empty uid finds nothing (live 2026-11-03).
const KST = 9 * 3600_000;
const fmtMs = (ms) => (Number.isFinite(ms) ? new Date(ms + KST).toISOString().slice(0, 16).replace("T", " ") : "");

export async function fetchDrive(session, { folder = null, query = "", page = 1, count = 30 } = {}, { fetch } = {}) {
  const out = [];
  for (const uid of folder ? [folder] : ["MY_ROOT", "CO_ROOT"]) {
    const data = await request(session, "/ecm/ecm040A01", { uid, page: String(page), pageSize: count, searchText: query,
      searchType: "", includeChild: Boolean(query), sortField: "", sortOrder: "", flagUseListCount: true }, { fetch });
    out.push(...rowsOf(data, "list", "/ecm/ecm040A01"));
  }
  return out.map((x) => {
    const isFolder = x.fileExt === "folder";
    return { uid: x.uid ?? null, name: x.name || "", folder: isFolder, size: isFolder ? null : x.fileSize ?? null,
      modified: fmtMs(x.lastModifiedAt) };
  });
}

const TEXT = /\.(txt|md|csv|tsv|json|xml|log)$/i;

// the name from a download's content-disposition (filename*=UTF-8''...), else fallback
function nameOf(disposition, fallback) {
  try {
    return decodeURIComponent(/filename\*=UTF-8''([^;]+)/i.exec(disposition)?.[1] ?? "") || fallback;
  } catch {
    return fallback;   // a bad escape
  }
}

// bytes into dir under name, kept inside dir (the groupware's name must not climb out)
function saveIn(dir, name, fallback, bytes) {
  const safe = String(name).replace(/[\\/\0]/g, "_");
  const path = join(dir, [".", "..", ""].includes(safe) ? String(fallback) : safe);
  writeFileSync(path, bytes);
  return path;
}

// the file into a fresh temp directory under its own name; a UTF-8 text file's text comes back too
export async function readDriveFile(session, { uid } = {}, { fetch } = {}) {
  const { bytes, disposition } = await request(session, "/ecm/ecm017A02", { docUIDs: String(uid) }, { fetch, file: true }) || {};
  if (!Buffer.isBuffer(bytes)) throw new GroupwareError(`파일(uid ${uid})을 받지 못했습니다. drive_list의 파일 uid인지 확인해 주세요.`);
  const name = nameOf(disposition, String(uid));
  const path = saveIn(mkdtempSync(join(tmpdir(), "amaranth10-drive-")), name, uid, bytes);
  const out = { name, size: bytes.length, saved_to: path };
  if (TEXT.test(name)) {
    try {
      const s = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      out.text = s.length > 20000 ? `${s.slice(0, 20000)} …(생략)` : s;
    } catch {}   // not UTF-8 (an EUC-KR csv): the saved file only
  }
  return out;
}

// ---- approval attachments. The viewer (eap111A04) lists them in fileList; each comes from ecm001A03 as
// multipart: moduleGbn EAP, fileSn = the fileKey, authKeyMap {compSeq, empSeq (the reader), docId, migYn "0"}
// (the web client's approval popup, live 2026-12-10). Other moduleGbn or authKeyMap shapes are refused.
const fileLabel = (f) => `${f.fileNm || f.dispFileNm || f.fileKey}${f.fileExtsn ? `.${f.fileExtsn}` : ""}`;

export async function downloadApprovalAttachments(session, { doc_id, form_id, file = null } = {}, { fetch } = {}) {
  const data = (await request(session, "/eap/eap111A04", { doc_id: String(doc_id), form_id: String(form_id), bindType: "P",
    doc_auth: "0", mode: "", approkey: "", spApprokey: "", docToken: "" }, { fetch })) || {};
  if (!data.docTitle && !(data.line || []).length) {
    throw new GroupwareError(`결재 문서(doc_id ${doc_id}, form_id ${form_id})를 찾을 수 없습니다. approval_list의 doc_id·form_id를 넣어 주세요.`);
  }
  const list = Array.isArray(data.fileList) ? data.fileList : [];
  if (!list.length) return { title: data.docTitle || "", files: [] };
  const pick = file === null || file === undefined ? "" : String(file).trim();
  const wanted = !pick ? list
    : list.filter((f, i) => String(i + 1) === pick || fileLabel(f) === pick || String(f.fileNm || "") === pick);
  if (!wanted.length) {
    throw new GroupwareError(`첨부 '${pick}'이(가) 없습니다. 이 문서의 첨부: ${list.map((f, i) => `${i + 1}. ${fileLabel(f)}`).join(", ")}`);
  }
  const { compSeq, empSeq } = session.user || {};
  const dir = mkdtempSync(join(tmpdir(), "amaranth10-approval-"));
  const files = [];
  for (const f of wanted) {
    const form = new FormData();
    form.append("authKeyMap", JSON.stringify({ compSeq, empSeq, docId: String(doc_id), migYn: "0" }));
    form.append("fileSn", String(f.fileKey));
    form.append("moduleGbn", "EAP");
    form.append("isPreview", "false");
    const got = await request(session, "/ecm/ecm001A03", form, { fetch, file: true });
    if (!Buffer.isBuffer(got?.bytes)) throw new GroupwareError(`첨부 '${fileLabel(f)}'을(를) 받지 못했습니다.`);
    const name = nameOf(got.disposition, fileLabel(f));
    files.push({ name, size: got.bytes.length, saved_to: saveIn(dir, name, f.fileKey, got.bytes) });
  }
  return { title: data.docTitle || "", files };
}
