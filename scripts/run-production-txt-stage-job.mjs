#!/usr/bin/env node

import {
  runProductionTxtStageJob,
} from "../src/services/SpecialOrderTxtProductionWorkerService.js";

const fileId = process.argv[2];

if (process.argv.length !== 3) {
  console.error("INVALID_WORKER_ARGUMENTS");
  process.exitCode = 2;
} else {
  try {
    const job = await runProductionTxtStageJob(fileId);

    console.log(JSON.stringify({
      fileId: job.fileId,
      status: job.status,
      importId: job.importId,
      activated: job.activated,
    }, null, 2));
  } catch (error) {
    console.error(
      "PRODUCTION WORKER REFUSED:",
      error.message
    );
    process.exitCode = 1;
  }
}
