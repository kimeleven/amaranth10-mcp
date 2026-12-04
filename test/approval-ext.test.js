import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { GroupwareError } from "../src/client.js";
import { downloadApprovalFile, extractApprovalTables, fetchApprovalFiles, fetchApprovalItems, parseApprovalBody,
  toIsoDate, toNumber } from "../src/approval_ext.js";

const SESSION = { base: "https://gw.example.com", token: "G1|E1|R1", signKey: "k", user: {} };
function fake(handler, calls = []) {
  const fetch = async (url, init) => {
    const path = new URL(url).pathname;
    calls.push({ path, body: JSON.parse(init.body) });
    const r = handler(path);
    if (r?.file) return new Response(r.file, { headers: { "content-disposition": r.disposition } });
    return new Response(JSON.stringify({ resultCode: 0, resultData: r }));
  };
  return { fetch, calls };
}
const T = (head, ...rows) => `<table><tr>${head.map((h) => `<th>${h}</th>`).join("")}</tr>`
  + rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("") + "</table>";

test("standard item table: numbers, due date, total row skipped", () => {
  const html = `<p>발주 요청</p>${T(["품목", "규격", "수량", "단위", "단가", "금액", "납기", "비고"],
    ["볼트 M8", "SUS304", "1,200", "EA", "150", "180,000", "2026-12-10", ""],
    ["너트 M8", "", "1,200", "EA", "80", "96,000", "2026.12.12", "급함"], ["합계", "", "", "", "", "276,000", "", ""])}`;
  const out = parseApprovalBody(html);
  assert.equal(out.ok, true);
  assert.equal(out.items.length, 2);
  assert.deepEqual(out.items[0], { item: "볼트 M8", spec: "SUS304", qty: 1200, unit: "EA", unit_price: 150, amount: 180000,
    due: "2026-12-10", due_iso: "2026-12-10" });
  assert.equal(out.items[1].due_iso, "2026-12-12");
  assert.equal(out.items[1].note, "급함");
});

test("header variants: spaces, units in parentheses, other names, colspan, nbsp", () => {
  const html = T(["품&nbsp;명", "수 량", "단가(원)", "납기일자"], ["케이블 5m", "10", "3,500", "20261231"]);
  const out = parseApprovalBody(html);
  assert.equal(out.ok, true);
  assert.deepEqual(out.items[0], { item: "케이블 5m", qty: 10, unit_price: 3500, due: "20261231", due_iso: "2026-12-31" });
  const merged = `<table><tr><th colspan="2">품목</th><th>수량</th></tr><tr><td>A</td><td>(스펙)</td><td>3</td></tr></table>`;
  assert.equal(parseApprovalBody(merged).items[0].qty, 3);
});

test("multiple tables and nested html; label/value fields", () => {
  const html = `<table><tr><th>거래처</th><td>(주)가나다</td><th>납기</th><td>2026년 12월 5일</td></tr></table>`
    + T(["품목", "수량"], ["<b>모터</b><br>2종", "4"]);
  const out = parseApprovalBody(html);
  assert.equal(out.items[0].item, "모터 2종");
  assert.equal(out.fields.vendor, "(주)가나다");
  assert.equal(out.fields.due_iso, "2026-12-05");
});

test("failure returns raw text, never throws", () => {
  for (const html of ["<p>그냥 본문입니다</p>", "", null, T(["이름", "전화"], ["a", "b"]), "<table><tr><th>품목"]) {
    const out = parseApprovalBody(html);
    assert.equal(out.ok, false);
    assert.ok(out.reason && "raw_text" in out);
  }
  assert.match(parseApprovalBody("<p>그냥 본문입니다</p>").raw_text, /그냥 본문/);
});

test("helpers", () => {
  assert.equal(toNumber("1,234원"), 1234);
  assert.equal(toNumber("abc"), null);
  assert.equal(toIsoDate("2026/1/5"), "2026-01-05");
  assert.equal(toIsoDate("13월"), null);
  assert.equal(extractApprovalTables("").tables.length, 0);
});

test("open must be explicit: no request without open=true", async () => {
  const { fetch, calls } = fake(() => ({}));
  for (const fn of [fetchApprovalItems, fetchApprovalFiles, downloadApprovalFile]) {
    const out = await fn(SESSION, { doc_id: "1", form_id: "2", file_id: "f" }, { fetch });
    assert.equal(out.opened, false);
    assert.match(out.message, /열람/);
  }
  assert.deepEqual(calls, []);
});

test("fetchApprovalItems with mock viewer reply; unknown doc is GroupwareError", async () => {
  const { fetch, calls } = fake(() => ({ docTitle: "발주 품의", empName: "김", line: [{}], docContents: T(["품목", "수량"], ["A", "2"]) }));
  const out = await fetchApprovalItems(SESSION, { doc_id: "9", form_id: "3", open: true }, { fetch });
  assert.equal(calls[0].path, "/eap/eap111A04");
  assert.deepEqual([out.opened, out.ok, out.title, out.items], [true, true, "발주 품의", [{ item: "A", qty: 2 }]]);
  await assert.rejects(fetchApprovalItems(SESSION, { doc_id: "9", form_id: "3", open: true }, { fetch: fake(() => ({})).fetch }), GroupwareError);
});

test("approval files list and download (mock; endpoint unverified)", async () => {
  const f = fake(() => ({ docTitle: "x", attachCnt: 1, attachList: [{ fileId: "F1", fileName: "발주서.xlsx", fileSize: 10 }] }));
  const out = await fetchApprovalFiles(SESSION, { doc_id: "1", form_id: "2", open: true }, f);
  assert.deepEqual(out.files, [{ file_id: "F1", name: "발주서.xlsx", size: 10 }]);
  const odd = await fetchApprovalFiles(SESSION, { doc_id: "1", form_id: "2", open: true },
    fake(() => ({ docTitle: "x", attachCnt: 2 })));
  assert.ok(odd.warning);
  const d = fake(() => ({ file: Buffer.from("hello"), disposition: "attachment; filename*=UTF-8''%EB%B0%9C%EC%A3%BC.txt" }));
  const got = await downloadApprovalFile(SESSION, { doc_id: "1", form_id: "2", file_id: "F1", open: true }, d);
  assert.equal(got.name, "발주.txt");
  assert.equal(readFileSync(got.saved_to, "utf8"), "hello");
  assert.deepEqual(d.calls[0].body, { doc_id: "1", form_id: "2", file_id: "F1" });
});

test("the extension only calls the viewer and the download path (no write/approve endpoint)", () => {
  const src = readFileSync(new URL("../src/approval_ext.js", import.meta.url), "utf8");
  assert.deepEqual([...new Set(src.match(/"\/[a-z]+\/[a-z]+\d+A\d+"/g))].sort(), ['"/eap/eap111A04"', '"/eap/eap111A09"']);
});
