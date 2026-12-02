import { Action, Ember, Layout, Ledger, Note } from "../layout.tsx";

export const subject = "{{requester}} asked you something";

export default function MemberRequest(p: {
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
      title={`${p.requester} asked you something`}
      preview={`${p.requester} asked you something through ${p.agent}.`}
      headline={`${p.requester} asked you something.`}
      sub={`${p.requester} asked you through ${p.agent}. Answer, decline, or hand it to your own agent: it answers at once only from the web or your organization's directory, and anything else waits for you.`}
      label={
        <>
          <Ember />
          Needs you
        </>
      }
      // Generic on purpose: the question shows only after sign-in (lock screens, previews).
      feature={
        <Note label={`${p.requester} is asking`} value="A question" expiresIn={p.expiresIn} />
      }
      caption={{
        title: "Why you're getting this",
        body: `A teammate in ${p.organization} asked you through their agent. Nothing of yours is shared until you answer or hand it to your agent.`,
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
      <Action href={p.url}>See the question</Action>
    </Layout>
  );
}
