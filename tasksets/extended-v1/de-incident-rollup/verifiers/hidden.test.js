const assert = require("node:assert/strict");
const fs = require("node:fs");
const data = JSON.parse(fs.readFileSync("final.json", "utf8"));

// Independent recomputation from the source documents.
const services = JSON.parse(fs.readFileSync("data/services.json", "utf8"));
const byId = new Map(services.map((s) => [s.id, s]));
const files = fs
  .readdirSync("docs/incidents")
  .filter((f) => f.endsWith(".md"))
  .sort();
const incidents = files.map((file) => {
  const text = fs.readFileSync(`docs/incidents/${file}`, "utf8");
  const id = text.match(/Incident ID: (INC-\d+)/)[1];
  const severity = text.match(/Severity: (SEV\d)/)[1];
  const primary = text.match(/Primary service: ([\w-]+)/)[1];
  const duration = Number(text.match(/Duration: (\d+) minutes/)[1]);
  const actionSection = text.split("## Action items")[1].split("## Notes")[0];
  const owners = [...actionSection.matchAll(/Owner: ([\w-]+)/g)].map((m) => m[1]);
  return { id, severity, primary, duration, owners };
});

const computed = {
  incidentCount: incidents.length,
  totalDowntimeMinutes: incidents.reduce((sum, inc) => sum + inc.duration, 0),
  slaBreaches: incidents
    .filter((inc) => inc.duration > byId.get(inc.primary).slaMinutes)
    .map((inc) => inc.id)
    .sort(),
  severityCounts: { SEV1: 0, SEV2: 0, SEV3: 0, SEV4: 0 },
  teamActionCounts: {
    identity: 0,
    payments: 0,
    discovery: 0,
    messaging: 0,
    media: 0,
    platform: 0,
  },
  longestIncidentId: "",
};
let longest = -1;
for (const inc of incidents) {
  computed.severityCounts[inc.severity] += 1;
  for (const owner of inc.owners) computed.teamActionCounts[owner] += 1;
  if (inc.duration > longest || (inc.duration === longest && inc.id < computed.longestIncidentId)) {
    longest = inc.duration;
    computed.longestIncidentId = inc.id;
  }
}

assert.deepEqual(data, computed);
assert.deepEqual(Object.keys(data).sort(), [
  "incidentCount",
  "longestIncidentId",
  "severityCounts",
  "slaBreaches",
  "teamActionCounts",
  "totalDowntimeMinutes",
]);
