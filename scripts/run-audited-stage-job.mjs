#!/usr/bin/env node

import {
  runTxtStageJob,
} from "../src/services/SpecialOrderTxtStageWorkerService.js";

const fileId = process.argv[2];

if (
  process.argv.length !== 3 ||
  !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(fileId || "")
) {
  console.error("INVALID_FILE_ID");
  process.exit(2);
}

try {
  const result = await runTxtStageJob(fileId);

  console.log(JSON.stringify({
    fileId: result.fileId,
    status: result.status,
    importId: result.importId,
    activated: result.activated,
  }, null, 2));
} catch (error) {
  console.error(
    "STAGE JOB REFUSED:",
    error.message
  );

  process.exitCode = 1;
}
