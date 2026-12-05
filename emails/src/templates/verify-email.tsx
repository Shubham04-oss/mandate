import { Code, Layout } from "../layout.tsx";

export const subject = "Confirm your email for oryxa";

export default function VerifyEmail(p: {
  assets: string;
  email: string;
  code: string;
  expiresIn: string;
}) {
  return (
    <Layout
      assets={p.assets}
      title="Confirm your email"
      preview="One code, and your account is ready."
      headline="Confirm your email."
      sub={
        <>
          Enter this code to confirm <span style={{ fontWeight: 600 }}>{p.email}</span> and finish
          setting up your account.
        </>
      }
      label="Confirmation code"
      feature={<Code code={p.code} expiresIn={p.expiresIn} />}
      caption={{
        title: "Didn't ask for this?",
        body: "You can ignore this email. Nothing is set up without the code, and an account you already have stays as it is.",
      }}
      to={p.email}
    />
  );
}
