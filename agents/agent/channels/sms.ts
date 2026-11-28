// SMS on the environment's shared number, behind the core: its own channel file, so eve reports
// its sessions as `channel:sms` and the core's registry matches them to SMS threads.

import { phoneChannel } from "./whatsapp.ts";

export default phoneChannel("sms");
