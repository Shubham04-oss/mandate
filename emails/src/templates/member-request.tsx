import { Action, Ember, GlassNote, Layout, Ledger } from "../layout.tsx";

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
      scene="moon-dawn-v2"
      headline={`${p.requester} asked you something.`}
      sub={`${p.requester} asked you through ${p.agent}. You decide whether to answer, decline, or let your own agent draft a reply for you to approve.`}
      chip={
        <>
          <Ember />
          Needs you
        </>
      }
      // Generic on purpose: the question shows only after sign-in (lock screens, previews).
      feature={
        <GlassNote label={`${p.requester} is asking`} value="A question" expiresIn={p.expiresIn} />
      }
      caption={{
        title: "Why you're getting this",
        body: `A teammate in ${p.organization} asked you through their agent. Nothing is shared until you answer.`,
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
