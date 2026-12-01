// Writes the reference datasets into test/reference with the generator of ncros2_ut_dataset (the
// format's reference implementation). Needs the ROS workspace sourced; the viewer itself does not.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const directory = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "test", "reference");
const result = spawnSync("ros2", ["run", "ncros2_ut_dataset", "ut_dataset_generate.py", directory], { stdio: "inherit" });
if (result.error) {
  console.error("Could not run the generator: source the ROS workspace that holds ncros2_ut_dataset first.");
  process.exit(1);
}
process.exit(result.status ?? 1);
