import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runProcess } from "../../runner";

// The envelope and pull spilling with plain python3: the platform drivers' libraries come from uv.
const python = Bun.which("python3");

const driver = `
import sys
sys.path.insert(0, ${JSON.stringify(import.meta.dir)})
from base import Driver, DriverError, table_result
from protocol import serve

class Fake(Driver):
    platform = "fake"
    def test(self, args):
        return {"connection": self.connection, "nan": float("nan"), "big": 10 ** 30}
    def pull(self, args):
        rows = [(i, f"row {i}", {"i": i}) for i in range(args["rows"])]
        return table_result(self.connection, self.cwd, ["id", "name", "meta"], rows, False, args.get("output_file"))
    def push(self, args):
        print("library noise")
        raise DriverError("no writes here")

serve(Fake)
`;

async function call(op: string, args: Record<string, unknown>, cwd: string) {
  return runProcess([python!, "-c", driver], JSON.stringify({ op, connection: "fake-dev", config: {}, args }), { cwd, env: process.env });
}

test.skipIf(!python)("a Python driver answers in the envelope, with strict JSON and its errors as messages", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "daisy-bloom-python-driver-"));
  try {
    expect(await call("test", {}, cwd)).toEqual({ ok: true, data: { connection: "fake-dev", nan: "nan", big: 10 ** 30 } });
    expect(await call("push", {}, cwd)).toEqual({ ok: false, error: "no writes here" });
    expect(await call("inspect", {}, cwd)).toEqual({ ok: false, error: "fake does not support inspect" });
    expect(await call("drop", {}, cwd)).toEqual({ ok: false, error: "Expected { op: test | inspect | pull | push, config, args }" });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test.skipIf(!python)("a small pull answers inline; a large one or an output_file spills to the workspace", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "daisy-bloom-python-driver-"));
  try {
    expect(await call("pull", { rows: 2 }, cwd)).toEqual({
      ok: true,
      data: { columns: ["id", "name", "meta"], row_count: 2, rows: [[0, "row 0", { i: 0 }], [1, "row 1", { i: 1 }]] },
    });
    const spilled = await call("pull", { rows: 150, output_file: "out/rows.csv" }, cwd);
    expect(spilled.ok && spilled.data).toMatchObject({ file: join("out", "rows.csv"), row_count: 150 });
    expect(spilled.ok && (spilled.data as { preview_rows: unknown[] }).preview_rows.length).toBe(10);
    const csv = await readFile(join(cwd, "out", "rows.csv"), "utf8");
    expect(csv.split(/\r?\n/).slice(0, 2)).toEqual(["id,name,meta", `0,row 0,"{""i"": 0}"`]);
    expect(await call("pull", { rows: 1, output_file: "../outside.csv" }, cwd)).toEqual({ ok: false, error: "Data file must be inside the workspace" });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
