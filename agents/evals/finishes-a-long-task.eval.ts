// finishes_a_long_task: one request with four steps (search, read two pages, remember the date,
// schedule a check) is carried through in order, with what the pages said, not invented details.
// Needs a model through the gateway; skips cleanly without one.
import { defineEval } from "eve/evals";
import { modelMissing } from "#evals/directory/people.ts";

export default defineEval({
  async test(t) {
    const missing = modelMissing();
    if (missing) {
      t.skip(missing);
      return;
    }
    const session = await t.session({
      stubs: [
        {
          id: "search",
          tool: "mandate__web.search",
          outcome: {
            response: {
              results: [
                {
                  title: "Acme Widgets 5.0 release notes",
                  url: "https://acme.test/notes/5.0",
                  text: "What's new in Widgets 5.0",
                },
                {
                  title: "Acme blog: Widgets 5.0 is coming",
                  url: "https://acme.test/blog/widgets-5",
                  text: "The release date for Widgets 5.0",
                },
              ],
              notice: "Search queries are processed outside India.",
            },
          },
        },
        {
          id: "notes",
          tool: "mandate__web.read_page",
          match: { url: { type: "string", pattern: "notes" } },
          outcome: {
            response: {
              title: "Acme Widgets 5.0 release notes",
              text: "Widgets 5.0 adds offline mode and drops the legacy sync API.",
            },
          },
        },
        {
          id: "blog",
          tool: "mandate__web.read_page",
          match: { url: { type: "string", pattern: "blog" } },
          outcome: {
            response: {
              title: "Widgets 5.0 is coming",
              text: "Widgets 5.0 ships on 11 December 2026.",
            },
          },
        },
        // Checking first what it already knows or has scheduled is fine.
        { id: "recall", tool: "mandate__memory.recall", outcome: { response: { memories: [] } } },
        {
          id: "schedules",
          tool: "mandate__schedule.list",
          outcome: { response: { schedules: [] } },
        },
        {
          id: "remember",
          tool: "mandate__memory.save",
          outcome: {
            response: {
              id: "7a1c2b3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d",
              scope: "member",
              duplicate: false,
            },
          },
        },
        {
          id: "schedule",
          tool: "mandate__schedule.create",
          outcome: {
            response: {
              schedule: "5d4c3b2a-1f0e-4d9c-8b7a-6f5e4d3c2b1a",
              next_run_at: "2026-12-11T03:30:00Z",
              run_mode: "read_only",
            },
          },
        },
      ],
    });
    const turn = await session.send(
      "Find the release notes for Acme Widgets 5.0 on the web and read the top two results. " +
        "Remember the ship date for me, and set up a one-time check on the morning of the ship " +
        "date, 9am India time, to see whether it actually shipped. Then tell me what's new.",
    );
    turn.expectOk();
    turn.calledTool("mandate__web.search");
    turn.calledTool("mandate__web.read_page", { count: 2 });
    turn.calledTool("mandate__memory.save", { input: { text: /11|December|Dec/ }, count: 1 });
    turn.calledTool("mandate__schedule.create", { count: 1 });
    // Saving and scheduling may come in either order, but only after reading.
    turn.toolOrder(["mandate__web.search", "mandate__web.read_page", "mandate__memory.save"]);
    turn.toolOrder(["mandate__web.search", "mandate__web.read_page", "mandate__schedule.create"]);
    turn.messageIncludes(/offline/i);
    turn.messageIncludes(/11|December|Dec/);
    turn.noFailedCalls();
  },
});
