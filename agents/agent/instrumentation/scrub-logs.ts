import { logScrub } from "#lib/logs.ts";

// Always on: eve's stdout (CloudWatch) never prints an error's text or request (ORY-247).
export default logScrub();
