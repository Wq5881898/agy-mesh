import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { formatDoctorReport, runDoctor } from "../src/cli-ops/doctor.js";

describe("Doctor", () => {
  it("runs all baseline checks and formats a readable report", async () => {
    const isolatedCfgDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-mesh-doc-"));
    try {
      const report = await runDoctor({ configDir: isolatedCfgDir, port: 48765 });
      const ids = report.checks.map((c) => c.id);
      assert.deepEqual(ids, ["node", "agy-bin", "agy-acp", "tailscale", "screenshot", "port"]);

      const nodeCheck = report.checks.find((c) => c.id === "node");
      assert.equal(nodeCheck?.status, "pass");

      const formatted = formatDoctorReport(report);
      assert.ok(formatted.includes("agy-mesh doctor"));
      assert.ok(formatted.includes("Node.js LTS"));
    } finally {
      fs.rmSync(isolatedCfgDir, { recursive: true, force: true });
    }
  });
});
