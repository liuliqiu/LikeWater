import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Isolate tests from any real per-user LikeWater config/credentials.
const configHome = fs.mkdtempSync(path.join(os.tmpdir(), "lw-test-xdg-"));
const appData = fs.mkdtempSync(path.join(os.tmpdir(), "lw-test-appdata-"));
process.env.XDG_CONFIG_HOME = configHome;
process.env.APPDATA = appData;
