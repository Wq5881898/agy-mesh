import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { applyPeerAlias } from "../src/cli-ops/alias.js";
import { renderPerPeerSkillMarkdown, toPeerSkillName } from "../src/cli-ops/mcp-config.js";
import { resolvePeerStrict } from "../src/peer-client/router.js";
import type { NodeConfig, PeerDefinition } from "../src/types.js";

function peer(nodeId: string, alias?: string): PeerDefinition {
  return { nodeId, alias, url: `http://127.0.0.1:1/${nodeId}`, token: "x".repeat(20), os: "windows", addedAt: "2026-01-01T00:00:00Z" };
}

function cfg(): NodeConfig {
  return { nodeId: "self", peers: [peer("qcalg"), peer("qy7000"), peer("218")] } as unknown as NodeConfig;
}

describe("peer aliases", () => {
  it("resolves alias, nodeId, and peer-<alias> to the same machine, case-insensitively", () => {
    const c = cfg();
    applyPeerAlias(c, "qcalg", "qc");
    for (const name of ["qc", "QC", "peer-qc", "qcalg"]) {
      const r = resolvePeerStrict(c, name);
      assert.equal(r.ok, true, name);
      if (r.ok) assert.equal(r.peer.nodeId, "qcalg");
    }
    assert.equal(resolvePeerStrict(c, "q").ok, false);
  });

  it("rejects clashing or invalid aliases and supports clearing", () => {
    const c = cfg();
    applyPeerAlias(c, "qcalg", "qc");
    assert.throws(() => applyPeerAlias(c, "qy7000", "qc"), /already used/);
    assert.throws(() => applyPeerAlias(c, "qy7000", "218"), /already used/);
    assert.throws(() => applyPeerAlias(c, "qy7000", "bad name"), /Invalid alias/);
    assert.throws(() => applyPeerAlias(c, "nope", "x"), /Unknown peer/);
    applyPeerAlias(c, "qc", null);
    assert.equal(c.peers[0]!.alias, undefined);
  });

  it("names the skill after the alias and mentions the full nodeId", () => {
    const p = peer("qcalg", "qc");
    assert.equal(toPeerSkillName(p.alias ?? p.nodeId), "peer-qc");
    const md = renderPerPeerSkillMarkdown(p);
    assert.match(md, /name: peer-qc/);
    assert.match(md, /peer="qcalg"/);
    assert.match(md, /Short name "qc"/);
  });
});
