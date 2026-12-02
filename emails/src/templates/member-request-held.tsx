import { Action, Ember, Layout, Ledger, Note } from "../layout.tsx";

export const subject = "Your agent's answer to {{requester}} is waiting for you";

export default function MemberRequestHeld(p: {
  assets: string;
  email: string;
  requester: string;
  agent: string;
  organization: string;
  url: string;
  expiresIn: string;
}) {
  return (
    <Layout
      assets={p.assets}
      title={`Your agent's answer to ${p.requester} is waiting for you`}
      preview={`Your agent drafted an answer to ${p.requester}. It's waiting for you.`}
      headline="Your agent's draft is waiting for you."
      sub={`Your agent drafted an answer to ${p.requester}'s question. Nothing is sent until you send it, edit it, write your own or decline.`}
      label={
        <>
          <Ember />
          Needs you
        </>
      }
      // Generic on purpose: the question, the draft and what it used show only after sign-in.
      feature={<Note label="Your agent's draft" value="Waiting for you" expiresIn={p.expiresIn} />}
      caption={{
        title: "Why you're getting this",
        body: `You handed ${p.requester}'s question in ${p.organization} to your agent. Its draft may draw on something only you can see, so it waits for you.`,
      }}
      to={p.email}
    >
      <Ledger
        rows={[
          ["Asked by", p.requester],
          ["Through", p.agent],
          ["Organization", p.organization],
        ]}
      />
      <Action href={p.url}>Review the draft</Action>
    </Layout>
  );
}
