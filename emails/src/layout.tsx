import {
  Body,
  Button,
  Container,
  Head,
  Html,
  Img,
  Link,
  Preview,
  Text,
} from "@react-email/components";
import type { CSSProperties, ReactNode } from "react";
import { brand, type Field, fields, font, nebula, useField } from "./theme.ts";

const SUPPORT = "support@oryxa.in";

/** Legacy HTML attributes some mail apps still read where they ignore CSS. */
const attrs = (a: Record<string, string>) => a as Record<string, string>;

/**
 * No picture (owner's pick, ORY-92): the mark, a split header (one idea, one sentence), a nebula
 * hairline, the label and the email's key detail straight on the page, the action, a caption,
 * then another hairline and the footer under the wordmark.
 */
export function Layout(props: {
  assets: string;
  /** The document title, for screen readers and the browser tab of "view online". */
  title: string;
  preview: string;
  headline: ReactNode;
  sub: ReactNode;
  /** The small label over the key detail, e.g. "Sign-in code". */
  label: ReactNode;
  /** The key detail: a Note or a Code. */
  feature: ReactNode;
  caption: { title: ReactNode; body: ReactNode };
  /** Who the email went to, shown in the footer. */
  to: string;
  /** What follows the key detail: the action, details. */
  children?: ReactNode;
}) {
  const f = useField();
  return (
    <Html lang="en">
      <Head>
        <title>{props.title}</title>
        {/* Stops iOS turning codes, dates and addresses into blue links. */}
        <meta name="format-detection" content="telephone=no,date=no,address=no,email=no,url=no" />
        {/* Declared so mail apps keep these colours instead of inverting them. */}
        <meta name="color-scheme" content={f.scheme} />
        <meta name="supported-color-schemes" content={f.scheme} />
        {/* One variable file covers 400 to 700; apps without web fonts use the system sans. */}
        <link
          rel="stylesheet"
          href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400..700&display=swap"
        />
        <style>
          {
            // Links iOS still detects take the surrounding colour instead of default blue.
            "a[x-apple-data-detectors]{color:inherit!important;text-decoration:none!important}"
          }
        </style>
      </Head>
      <Preview>{props.preview}</Preview>
      <Body style={{ margin: 0, backgroundColor: f.page, fontFamily: font }}>
        {/* Gmail drops <body> styles, so the page colour also lives on a full-width wrapper. */}
        <table
          width="100%"
          cellPadding={0}
          cellSpacing={0}
          role="presentation"
          {...attrs({ bgcolor: f.page })}
          style={{ backgroundColor: f.page, fontFamily: font }}
        >
          <tbody>
            <tr>
              <td>
                <Container style={{ maxWidth: 600, padding: "52px 32px 40px" }}>
                  <Mark assets={props.assets} />
                  <Text role="heading" aria-level={1} style={{ ...headline, color: f.headline }}>
                    {props.headline}
                  </Text>
                  <Text style={{ ...sub, color: f.ink2 }}>{props.sub}</Text>

                  <div style={{ ...nebulaLine, margin: "36px 0 28px" }} />
                  <Text style={{ ...labelStyle, color: f.strong }}>{props.label}</Text>
                  {props.feature}

                  {props.children}

                  <Text style={{ ...caption, color: f.strong }}>{props.caption.title}</Text>
                  <Text style={{ ...sub, marginTop: 6, color: f.ink2 }}>{props.caption.body}</Text>

                  <div style={{ ...nebulaLine, margin: "48px 0 28px" }} />
                  <Wordmark assets={props.assets} />
                  <Text style={{ ...foot, marginTop: 12, color: f.ink3 }}>
                    Sent to {props.to}. Questions? Write to{" "}
                    <Link href={`mailto:${SUPPORT}`} style={{ color: f.ink2 }}>
                      {SUPPORT}
                    </Link>
                    .
                  </Text>
                  <Text style={{ ...foot, marginTop: 4, color: f.ink3 }}>
                    Oryxa AI Private Limited
                  </Text>
                </Container>
              </td>
            </tr>
          </tbody>
        </table>
      </Body>
    </Html>
  );
}

/**
 * The Orbit logo, as images: Gmail and Outlook show no SVG, and most inboxes would not load the
 * typeface live type needs. Built by scripts/make-logo.mjs. The mark (collapsed) opens the email.
 */
export function Mark({ assets }: { assets: string }) {
  const f = useField();
  return (
    <Img
      src={`${assets}/oryxa-mark-${f.name === "dark" ? "night" : "light"}.png`}
      width={32}
      height={32}
      // Decorative: "Oryxa" would not fit 32px with images off; the sender and footer name it.
      alt=""
      style={{ ...logo, color: f.strong }}
    />
  );
}

/** The wordmark (expanded): the ring is the "o", the gold square the full stop. Signs the foot. */
export function Wordmark({ assets, field }: { assets: string; field?: Field }) {
  const f = useField();
  const night = (field ?? f.name) === "dark";
  return (
    <Img
      src={`${assets}/oryxa-wordmark-${night ? "night" : "light"}.png`}
      width={71}
      height={20}
      alt="oryxa"
      style={{ ...logo, color: night ? fields.dark.strong : f.strong }}
    />
  );
}

/** The gold ember dot: only for the wordmark and for what needs the person. */
export function Ember() {
  return <span style={{ ...waiting, margin: "0 7px 1px 0", backgroundColor: brand.ember }} />;
}

/** A one-time code. One tap selects all of it, so it copies cleanly. */
export function Code({ code, expiresIn }: { code: string; expiresIn: string }) {
  const f = useField();
  return (
    <>
      <Text style={{ ...codeStyle, color: f.headline }}>
        <span style={{ userSelect: "all", WebkitUserSelect: "all" }}>{code}</span>
      </Text>
      <Expires in={expiresIn} />
    </>
  );
}

/** A small label over one strong line, and when it expires. */
export function Note({
  label,
  value,
  expiresIn,
}: {
  label: ReactNode;
  value: ReactNode;
  expiresIn: string;
}) {
  const f = useField();
  return (
    <>
      <Text style={{ margin: 0, fontSize: 13, lineHeight: "18px", color: f.ink2 }}>{label}</Text>
      <Text
        style={{
          margin: "4px 0 0",
          fontSize: 28,
          lineHeight: "34px",
          fontWeight: 600,
          letterSpacing: "-0.015em",
          color: f.headline,
          wordBreak: "break-word",
        }}
      >
        {value}
      </Text>
      <Expires in={expiresIn} />
    </>
  );
}

function Expires(props: { in: string }) {
  const f = useField();
  return (
    <Text style={{ ...expires, color: f.ink2 }}>
      {/* The waiting dot: the ember stays for the wordmark and Needs you only. */}
      <span style={waiting} />
      Expires in {props.in}
    </Text>
  );
}

/** The one action, with its full link written under it for apps that drop buttons. */
export function Action({ href, children }: { href: string; children: ReactNode }) {
  const f = useField();
  return (
    <>
      <div style={{ margin: "32px 0 0" }}>
        <Button
          href={href}
          style={{
            display: "inline-block",
            backgroundColor: f.buttonFill,
            color: f.buttonLabel,
            borderRadius: 9999,
            padding: "14px 24px",
            fontSize: 15,
            lineHeight: "15px",
            fontWeight: 600,
            letterSpacing: "-0.01em",
            textDecoration: "none",
          }}
        >
          {children}
          <span data-skip-in-text="true">&nbsp;&nbsp;→</span>
        </Button>
      </div>
      {/* Plain text already gives the link with the button's words, so this stays out of it. */}
      <Text
        data-skip-in-text="true"
        style={{ margin: "20px 0 0", fontSize: 13, lineHeight: "20px", color: f.ink3 }}
      >
        Button not working? Paste this link into your browser:
        <br />
        <Link
          href={href}
          style={{ color: f.link, textDecoration: "underline", wordBreak: "break-all" }}
        >
          {href}
        </Link>
      </Text>
    </>
  );
}

/** Label and value rows split by faint hairlines, straight on the page. */
export function Ledger({ rows }: { rows: [string, ReactNode][] }) {
  const f = useField();
  const cell: CSSProperties = {
    padding: "12px 0",
    borderTop: `1px solid ${f.hairline}`,
    fontSize: 14,
    lineHeight: "20px",
    verticalAlign: "top",
  };
  return (
    <table
      width="100%"
      cellPadding={0}
      cellSpacing={0}
      role="presentation"
      className="ledger"
      style={{ margin: "32px 0 0" }}
    >
      <tbody>
        {rows.map(([label, value]) => (
          <tr key={label}>
            <td style={{ ...cell, color: f.ink3, width: 112 }}>{label}</td>
            <td style={{ ...cell, color: f.strong, fontWeight: 500 }}>{value}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

// With images off, the alt text stands in for the logo in the brand's weight.
const logo: CSSProperties = {
  display: "block",
  border: 0,
  fontSize: 18,
  fontWeight: 700,
  lineHeight: "20px",
};
const waiting: CSSProperties = {
  display: "inline-block",
  width: 7,
  height: 7,
  borderRadius: 4,
  margin: "0 8px 1px 0",
  backgroundColor: brand.periwinkle,
};
const headline: CSSProperties = {
  margin: "56px 0 0",
  fontSize: 40,
  lineHeight: "42px",
  fontWeight: 600,
  letterSpacing: "-0.03em",
};
const sub: CSSProperties = { margin: "18px 0 0", fontSize: 17, lineHeight: "27px" };
const labelStyle: CSSProperties = {
  margin: "0 0 14px",
  fontSize: 13,
  lineHeight: "18px",
  fontWeight: 600,
};
const codeStyle: CSSProperties = {
  margin: 0,
  fontSize: 38,
  lineHeight: "42px",
  fontWeight: 600,
  letterSpacing: "0.32em",
  fontVariantNumeric: "tabular-nums",
};
const expires: CSSProperties = {
  margin: "10px 0 0",
  fontSize: 13,
  lineHeight: "18px",
  fontWeight: 500,
};
const caption: CSSProperties = {
  margin: "40px 0 0",
  fontSize: 20,
  lineHeight: "26px",
  fontWeight: 600,
  letterSpacing: "-0.015em",
};
// The nebula's gas colours together, never one alone, as a drawn accent.
const nebulaLine: CSSProperties = {
  height: 2,
  lineHeight: "2px",
  fontSize: 1,
  backgroundColor: nebula.rose,
  backgroundImage: `linear-gradient(90deg, ${nebula.amber} 0%, ${nebula.rose} 50%, ${nebula.violet} 100%)`,
};
const foot: CSSProperties = { margin: 0, fontSize: 13, lineHeight: "19px" };
