import { describe, expect, test } from "bun:test";
import { MAX_CHARS, MAX_ROWS, shapeText, toPiReply } from "./output";

describe("MCP tool output", () => {
  test("small results pass through unchanged", () => {
    const text = JSON.stringify({ rows: [{ id: 1 }] });
    expect(shapeText(text)).toBe(text);
    expect(shapeText("plain")).toBe("plain");
  });

  test("the longest row list is cut with a note", () => {
    const rows = Array.from({ length: 250 }, (_, id) => [id, `name ${id}`]);
    const shaped = shapeText(JSON.stringify({ result: { data_typed_array: rows }, columns: ["id", "name"] }));
    const [json, note] = shaped.split("\n\n");
    expect(JSON.parse(json!).result.data_typed_array).toHaveLength(MAX_ROWS);
    expect(JSON.parse(json!).columns).toEqual(["id", "name"]);
    expect(note).toBe(`[Result truncated by Daisy Bloom. Showing ${MAX_ROWS} of 250 rows. Add LIMIT, select fewer columns or aggregate to see the rest.]`);
  });

  test("long text is cut by characters", () => {
    const shaped = shapeText("x".repeat(MAX_CHARS + 5));
    expect(shaped.startsWith("x".repeat(MAX_CHARS) + "\n\n[Result truncated")).toBe(true);
    expect(shaped).toContain(`of ${(MAX_CHARS + 5).toLocaleString("en-US")} characters`);
  });

  test("server errors stay tool errors with the server's message", () => {
    expect(toPiReply({ content: [{ type: "text", text: "permission denied" }], isError: true })).toEqual({
      content: [{ type: "text", text: "permission denied" }],
      isError: true,
    });
  });
});
