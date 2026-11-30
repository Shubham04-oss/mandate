/**
 * How each of the core's agent tools reads to people (docs/tools.md 2.2), so a step says
 * "Searched the web" rather than `web.search`.
 * ponytail: the core doesn't send tool titles, so a tool it adds shows by its id until named here.
 */
export type ToolWords = {
	/** Its plain name, e.g. on an approval: "Search the web". */
	title: string;
	doing: string;
	done: string;
	denied: string;
	failed: string;
};

const words = (
	title: string,
	doing: string,
	done: string,
	denied: string,
	failed: string,
): ToolWords => ({ title, doing, done, denied, failed });

export const toolWords: Record<string, ToolWords> = {
	"web.read_page": words(
		"Read a web page",
		"Reading a web page",
		"Read a web page",
		"Didn't read a web page",
		"Couldn't read a web page",
	),
	"web.submit_form": words(
		"Submit a form",
		"Submitting a form",
		"Submitted a form",
		"Didn't submit the form",
		"Couldn't submit the form",
	),
	"web.search": words(
		"Search the web",
		"Searching the web",
		"Searched the web",
		"Didn't search the web",
		"Couldn't search the web",
	),
	"web.session.open": words(
		"Open a page",
		"Opening a page",
		"Opened a page",
		"Didn't open the page",
		"Couldn't open the page",
	),
	"web.session.read": words(
		"Read the open page",
		"Reading the page",
		"Read the page",
		"Didn't read the page",
		"Couldn't read the page",
	),
	"web.session.act": words(
		"Act on a page",
		"Working on the page",
		"Worked on the page",
		"Didn't act on the page",
		"Couldn't act on the page",
	),
	"web.session.handoff": words(
		"Hand you the browser",
		"Handing you the browser",
		"Handed you the browser",
		"Didn't hand you the browser",
		"Couldn't hand you the browser",
	),
	"web.session.close": words(
		"Close the browser",
		"Closing the browser",
		"Closed the browser",
		"Didn't close the browser",
		"Couldn't close the browser",
	),
	"memory.recall": words(
		"Recall what it knows",
		"Recalling what it knows",
		"Recalled what it knows",
		"Didn't recall anything",
		"Couldn't recall anything",
	),
	"memory.save": words(
		"Remember something",
		"Remembering this",
		"Remembered this",
		"Didn't remember it",
		"Couldn't remember it",
	),
	"memory.forget": words(
		"Forget something",
		"Forgetting something",
		"Forgot something",
		"Didn't forget it",
		"Couldn't forget it",
	),
	"directory.resolve": words(
		"Find a teammate",
		"Looking up a teammate",
		"Looked up a teammate",
		"Didn't look up a teammate",
		"Couldn't look up a teammate",
	),
	"directory.expand": words(
		"Look up a team",
		"Looking up who's who",
		"Looked up who's who",
		"Didn't look up who's who",
		"Couldn't look up who's who",
	),
	ask_member: words(
		"Ask a teammate",
		"Asking a teammate",
		"Asked a teammate",
		"Didn't ask a teammate",
		"Couldn't ask a teammate",
	),
	"member_request.answer": words(
		"Answer a teammate",
		"Sending your answer",
		"Sent your answer",
		"Didn't send your answer",
		"Couldn't send your answer",
	),
	"pending.list": words(
		"Check what's waiting",
		"Checking what's waiting",
		"Checked what's waiting",
		"Didn't check what's waiting",
		"Couldn't check what's waiting",
	),
	"pending.get": words(
		"Check on a request",
		"Checking on a request",
		"Checked on a request",
		"Didn't check on the request",
		"Couldn't check on the request",
	),
	"pending.cancel": words(
		"Cancel a request",
		"Cancelling a request",
		"Cancelled a request",
		"Didn't cancel the request",
		"Couldn't cancel the request",
	),
	"schedule.create": words(
		"Set up a schedule",
		"Setting up a schedule",
		"Set up a schedule",
		"Didn't set up the schedule",
		"Couldn't set up the schedule",
	),
	"schedule.list": words(
		"Check schedules",
		"Checking schedules",
		"Checked schedules",
		"Didn't check schedules",
		"Couldn't check schedules",
	),
	"schedule.cancel": words(
		"Remove a schedule",
		"Removing a schedule",
		"Removed a schedule",
		"Didn't remove the schedule",
		"Couldn't remove the schedule",
	),
};

/** "Searched the web" as it reads mid-sentence: "Your agent searched the web". */
export const lower = (s: string) => s[0].toLowerCase() + s.slice(1);
