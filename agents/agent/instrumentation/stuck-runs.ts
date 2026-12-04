import { stuckRunCheck } from "#lib/stuck-runs.ts";

// Read at startup: no Postgres world, no check.
export default stuckRunCheck(process.env);
