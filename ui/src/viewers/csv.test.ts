import { expect, test } from "vitest";
import { parseCsv, serializeCsv } from "./CsvEditor";

test("quoted newlines, commas and trailing newline round-trip", () => {
  const src = 'name,value,note\nalpha,1,"quoted, with comma"\nbeta,2,"multi\nline"\n';
  const doc = parseCsv(src, "a.csv");
  expect(doc.rows).toEqual([
    ["name", "value", "note"],
    ["alpha", "1", "quoted, with comma"],
    ["beta", "2", "multi\nline"],
  ]);
  expect(serializeCsv(doc)).toBe(src);
});

test("BOM, semicolons and CRLF are preserved", () => {
  const src = "﻿a;b\r\n1;2\r\n";
  const doc = parseCsv(src, "a.csv");
  expect(doc.delimiter).toBe(";");
  expect(doc.bom).toBe(true);
  expect(serializeCsv(doc)).toBe(src);
});

test("ragged rows parse without padding", () => {
  const doc = parseCsv("a,b,c\n1\n2,3\n", "a.csv");
  expect(doc.rows[1]).toEqual(["1"]);
  expect(doc.rows[2]).toEqual(["2", "3"]);
});

test("tsv uses tabs", () => {
  expect(parseCsv("a\tb\n1\t2\n", "x.tsv").delimiter).toBe("\t");
});

test("LF files with a CRLF inside a quoted cell, and CR-only files, split into rows", () => {
  const src = 'name,address\nAnn,"1 Main St\r\nSpringfield"\nBob,"2 Oak Ave"\nCid,x\n';
  const doc = parseCsv(src, "a.csv");
  expect(doc.rows).toEqual([
    ["name", "address"],
    ["Ann", "1 Main St\r\nSpringfield"],
    ["Bob", "2 Oak Ave"],
    ["Cid", "x"],
  ]);
  expect(doc.newline).toBe("\n");
  expect(serializeCsv(doc)).toBe(src);
  const rows = [...doc.rows];
  rows[3] = ["Cid", "y"];
  expect(serializeCsv({ ...doc, rows })).toBe('name,address\nAnn,"1 Main St\r\nSpringfield"\nBob,"2 Oak Ave"\nCid,y\n');

  const cr = parseCsv("a,b\r1,2\r", "a.csv");
  expect(cr.rows).toEqual([
    ["a", "b"],
    ["1", "2"],
  ]);
  expect(serializeCsv({ ...cr, rows: [...cr.rows, ["3", "4"]] })).toBe("a,b\r1,2\r3,4\r");
});

test("editing a cell rewrites only its row and keeps the file's quoting", () => {
  const src = '"a","b"\n"1","2"\n3,"x, y"\n';
  const doc = parseCsv(src, "a.csv");
  const rows = [...doc.rows];
  rows[2] = ["4", "x, y"];
  expect(serializeCsv({ ...doc, rows })).toBe('"a","b"\n"1","2"\n4,"x, y"\n');

  const quoted = parseCsv('"a","b"\n"1","2"\n', "a.csv");
  expect(quoted.quoted).toBe(true);
  expect(serializeCsv({ ...quoted, rows: quoted.rows.map((row) => [...row, ""]) })).toBe('"a","b",""\n"1","2",""\n');
  expect(parseCsv("a,b\n1,2\n", "a.csv").quoted).toBe(false);
});

test("an empty file parses to no rows", () => {
  const doc = parseCsv("", "a.csv");
  expect(doc.rows).toEqual([]);
  expect(serializeCsv(doc)).toBe("");
});
