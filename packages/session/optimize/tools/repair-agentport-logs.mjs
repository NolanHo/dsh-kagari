// Dry-run repair for the 391 fork-era AgentPort child logs that the pristine
// reader rejects: they carry one assistant/message whose tool-call blocks
// advertise every tool/call, but it sits *after* those calls, so the v3->v4
// relationship rule fails on the first call.
//
// This script rewrites each log into /tmp/repair-dry, moving that assistant
// message immediately before the first tool/call it advertises, renumbering
// seqs, and remapping the sourceEventSeqs references. Nothing is written back
// to the corpus; every rewritten log is validated with the shipped reader's own
// validator before it counts as a success.
import { execFileSync } from "node:child_process";
import { constants as zlibConstants, zstdCompressSync } from "node:zlib";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const OUT = process.env.REPAIR_OUT ?? "/tmp/repair-dry";
const APPLY = process.argv.includes("--apply");
const STAMP = process.env.REPAIR_STAMP ?? "dry";
const SCAN = "/tmp/toolcall-scan.json";

const DSH_APP = process.env.DSH_APP;
if (!DSH_APP) {
  throw new Error("repair-agentport-logs: set DSH_APP to a built deepseek-harness checkout");
}

const { assertReleasedV4Relationships } = await import(
  join(DSH_APP, "packages/session/session-format-v3-to-v4/lib/index.js")
);
const { KNOWN_SESSION_EVENT_TYPES } = await import(
  join(DSH_APP, "packages/core/session/lib/index.js")
);

const files = JSON.parse(readFileSync(SCAN, "utf8")).files;
const report = { total: files.length, repaired: 0, alreadyValid: 0, failed: [], ok: [] };

for (const path of files) {
  let lines;
  try {
    lines = execFileSync("zstd", ["-dc", path], { maxBuffer: 1 << 28 })
      .toString("utf8")
      .split("\n")
      .filter((line) => line !== "");
  } catch (error) {
    report.failed.push({ path, reason: `decompress: ${error.message}` });
    continue;
  }

  const records = lines.map((line) => JSON.parse(line));
  const headerRecord = records[0];
  if (headerRecord?.type !== "session") {
    report.failed.push({ path, reason: "first record is not the session header" });
    continue;
  }
  const header = headerRecord;
  const events = records.slice(1);

  const validateAndWrite = (candidate, label) => {
    const artifact = { header, inheritedEventCount: 0, events: candidate };
    try {
      assertReleasedV4Relationships(artifact, KNOWN_SESSION_EVENT_TYPES);
    } catch (error) {
      report.failed.push({ path, reason: `${label}: ${error.message}` });
      return false;
    }
    const target = join(OUT, path.replace(/^\//, ""));
    mkdirSync(dirname(target), { recursive: true });
    // The backend writes one independently decodable Zstandard frame per record and
    // requires the first frame to hold exactly the header line; a single-frame stream
    // fails as "first frame is not exactly one header line".
    const serializedLines = [
      JSON.stringify(header),
      ...candidate.map((event) => JSON.stringify(event)),
    ];
    const frames = serializedLines.map((line) =>
      zstdCompressSync(Buffer.from(line + "\n"), {
        params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 },
      }),
    );
    writeFileSync(target, Buffer.concat(frames));
    return true;
  };

  // The fork-era AgentPort writer closed every step with the assistant message that
  // advertises that step's tool calls, so the whole log reads calls-then-advisory.
  // Restore the canonical per-step order: step/start, advisory, calls and results.
  const segments = [];
  let current = [];
  let inStep = false;
  for (const event of events) {
    if (event.type === "step/start") {
      if (current.length > 0) segments.push({ stepped: inStep, events: current });
      current = [event];
      inStep = true;
    } else {
      current.push(event);
      if (event.type === "step/end") {
        segments.push({ stepped: true, events: current });
        current = [];
        inStep = false;
      }
    }
  }
  if (current.length > 0) segments.push({ stepped: inStep, events: current });

  let movedAny = false;
  const reordered = [];
  for (const segment of segments) {
    if (!segment.stepped) {
      reordered.push(...segment.events);
      continue;
    }
    const assistants = segment.events.filter((event) => event.type === "assistant/message");
    const others = segment.events.filter((event) => event.type !== "assistant/message");
    const firstCall = others.findIndex((event) => event.type === "tool/call");
    const needsRepair =
      assistants.length > 0 &&
      firstCall !== -1 &&
      segment.events.findIndex((event) => event.type === "assistant/message") >
        segment.events.findIndex((event) => event.type === "tool/call");
    if (!needsRepair) {
      reordered.push(...segment.events);
      continue;
    }
    movedAny = true;
    const [start, ...rest] = others;
    const insertAt = rest.findIndex((event) => event.type === "tool/call");
    reordered.push(
      start,
      ...assistants,
      ...rest.slice(0, insertAt === -1 ? rest.length : insertAt),
      ...rest.slice(insertAt === -1 ? rest.length : insertAt),
    );
  }

  if (!movedAny) {
    if (validateAndWrite(events, "unchanged")) {
      report.alreadyValid += 1;
      report.ok.push(path);
    }
    continue;
  }

  const seqMap = new Map();
  events.forEach((event, index) => seqMap.set(event.seq, index));
  const final = reordered.map((event, index) => {
    const next = { ...event, seq: index };
    if (Array.isArray(event.data?.sourceEventSeqs)) {
      next.data = {
        ...event.data,
        sourceEventSeqs: event.data.sourceEventSeqs.map((seq) => seqMap.get(seq) ?? seq),
      };
    }
    return next;
  });

  if (validateAndWrite(final, "repaired")) {
    report.repaired += 1;
    report.ok.push(path);
  }
}

if (APPLY) {
  const backupRoot =
    process.env.BACKUP_DIR ?? join(tmpdir(), `fork-removal-corpus-repair-${STAMP}`);
  const applied = { copied: 0, failed: [] };
  for (const path of report.ok) {
    const repaired = join(OUT, path.replace(/^\//, ""));
    const backup = join(backupRoot, path.replace(/^\//, ""));
    try {
      mkdirSync(dirname(backup), { recursive: true });
      execFileSync("cp", ["-a", path, backup]);
      const staged = `${String(path)}.repair-tmp`;
      execFileSync("cp", ["-a", repaired, staged]);
      execFileSync("chmod", ["600", staged]);
      execFileSync("chown", ["root:root", staged]);
      execFileSync("mv", ["-f", staged, path]);
      applied.copied += 1;
    } catch (error) {
      applied.failed.push({ path, reason: error.message });
    }
  }
  report.applied = applied;
  report.backupRoot = backupRoot;
}
writeFileSync(
  process.env.REPAIR_REPORT ?? "/tmp/repair-dry-report.json",
  JSON.stringify(report, null, 1),
);
console.log(
  JSON.stringify(
    {
      total: report.total,
      repaired: report.repaired,
      alreadyValid: report.alreadyValid,
      failed: report.failed.length,
    },
    null,
    1,
  ),
);
for (const failure of report.failed.slice(0, 10))
  console.log("FAIL", failure.path, "->", failure.reason);
