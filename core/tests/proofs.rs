//! SMT proofs of platform policy invariants: need `cvc5` on PATH (or `CVC5`), run with `--ignored`.
//! See docs/policy-proofs.md.
use cedar_policy::{Effect, PolicySet, Schema};
use cedar_policy_symcc::{
    CedarSymCompiler, CompiledPolicySet, CompiledSchema, solver::LocalSolver,
};
use std::path::Path;
use std::process::Command;

// Each property is written as a policy set: "platform allows" must imply "property allows".
const NEVER_UNATTENDED_EXTERNAL_OR_DELETE: &str = r#"
permit (principal, action, resource is Tool)
when { resource.effect != "external" && resource.effect != "delete" };
"#;
const NOTHING_WITHOUT_GRANT: &str =
    "permit (principal, action, resource) when { context.granted };";
const GUEST_NEVER_UNATTENDED: &str =
    "permit (principal, action, resource) when { !context.guest };";
const READ_ONLY_RUN_ONLY_READS: &str = r#"
permit (principal, action, resource is Tool)
when { !(context.scheduled && context.run_mode == "read_only" && resource.effect != "read") };
"#;
const SCHEDULED_UNATTENDED_ONLY_READ_WRITE: &str = r#"
permit (principal, action, resource is Tool)
when { !(context.scheduled && context.run_mode != "read_write" && resource.effect != "read") };
"#;
const SCHEDULED_MODE_KNOWN: &str = r#"
permit (principal, action, resource)
when { !context.scheduled || context.run_mode == "read_only"
       || context.run_mode == "writes_ask" || context.run_mode == "read_write" };
"#;

// ORY-304: a member's own AI app (any source but the gateway) answers only under these.
const LOCAL_ONLY_INTERACTIVE: &str = r#"
permit (principal, action, resource)
when { context.source == "gateway" || context.run_kind == "interactive" };
"#;
const LOCAL_ONLY_OWN_TURN: &str = r#"
permit (principal, action, resource)
when { context.source == "gateway" || context.started_turn };
"#;
const LOCAL_TEAM_SWITCH: &str = r#"
permit (principal, action, resource)
when { context.source == "gateway" || context.team_allows };
"#;
const LOCAL_SOURCE_KNOWN: &str = r#"
permit (principal, action, resource)
when { context.source == "gateway" || context.source == "local_claude"
       || context.source == "local_codex" || context.source == "local_agy" };
"#;

fn policies_dir() -> &'static Path {
    Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/../policies"))
}

fn schema() -> Schema {
    let src = std::fs::read_to_string(policies_dir().join("schema.cedarschema")).unwrap();
    Schema::from_cedarschema_str(&src).unwrap().0
}

// Every *.cedar file, as the core loads them.
fn platform() -> PolicySet {
    let mut src = String::new();
    for entry in std::fs::read_dir(policies_dir()).unwrap() {
        let path = entry.unwrap().path();
        if path.extension().is_some_and(|x| x == "cedar") {
            src += &std::fs::read_to_string(path).unwrap();
            src += "\n";
        }
    }
    src.parse().unwrap()
}

/// With REQUIRE_PROOFS=1 (CI) a missing cvc5 fails the proof instead of skipping it.
fn cvc5_missing() -> bool {
    let bin = std::env::var("CVC5").unwrap_or_else(|_| "cvc5".into());
    if Command::new(bin).arg("--version").output().is_ok() {
        return false;
    }
    assert!(
        std::env::var("REQUIRE_PROOFS").as_deref() != Ok("1"),
        "cvc5 not on PATH and REQUIRE_PROOFS=1"
    );
    eprintln!("cvc5 not on PATH; skipping policy proof (see docs/policy-proofs.md)");
    true
}

/// Counterexamples (one per action) where `policies` allow a request that `property` does not.
async fn counterexamples(policies: &PolicySet, property: &str, actions: &[&str]) -> Vec<String> {
    let schema = schema();
    let compiled_schema = CompiledSchema::new(&schema).unwrap();
    let property: PolicySet = property.parse().unwrap();
    let envs: Vec<_> = schema
        .request_envs()
        .filter(|env| actions.contains(&env.action().id().unescaped()))
        .collect();
    for a in actions {
        assert!(
            envs.iter().any(|env| env.action().id().unescaped() == *a),
            "action {a} matches no request environment in the schema"
        );
    }
    let mut symcc = CedarSymCompiler::new(LocalSolver::cvc5().unwrap()).unwrap();
    let mut found = Vec::new();
    for env in envs {
        let allowed = CompiledPolicySet::compile(policies, &env, &compiled_schema).unwrap();
        let wanted = CompiledPolicySet::compile(&property, &env, &compiled_schema).unwrap();
        if let Some(cex) = symcc
            .check_implies_with_counterexample_opt(&allowed, &wanted)
            .await
            .unwrap()
        {
            found.push(format!("{}:\n{cex}", env.action()));
        }
    }
    found
}

#[tokio::test]
#[ignore]
async fn unattended_never_allowed_for_external_or_delete() {
    if cvc5_missing() {
        return;
    }
    let cex = counterexamples(
        &platform(),
        NEVER_UNATTENDED_EXTERNAL_OR_DELETE,
        &["invoke_unattended"],
    )
    .await;
    assert!(cex.is_empty(), "counterexample:\n{}", cex.join("\n"));
}

#[tokio::test]
#[ignore]
async fn nothing_allowed_without_grant() {
    if cvc5_missing() {
        return;
    }
    let cex = counterexamples(
        &platform(),
        NOTHING_WITHOUT_GRANT,
        &["invoke", "invoke_unattended"],
    )
    .await;
    assert!(cex.is_empty(), "counterexample:\n{}", cex.join("\n"));
}

// Shows the harness catches a violation: without the forbid, proof 1 must find a counterexample.
#[tokio::test]
#[ignore]
async fn removing_the_forbid_breaks_proof_one() {
    if cvc5_missing() {
        return;
    }
    let all = platform();
    let permits = all.policies().filter(|p| p.effect() == Effect::Permit);
    let permits = PolicySet::from_policies(permits.cloned()).unwrap();
    assert!(
        permits.num_of_policies() < all.num_of_policies(),
        "no forbid to remove"
    );
    let cex = counterexamples(
        &permits,
        NEVER_UNATTENDED_EXTERNAL_OR_DELETE,
        &["invoke_unattended"],
    )
    .await;
    assert!(!cex.is_empty(), "proof 1 held without the forbid");
    eprintln!("expected counterexample:\n{}", cex.join("\n"));
}

#[tokio::test]
#[ignore]
async fn a_guest_speaker_never_runs_unattended() {
    if cvc5_missing() {
        return;
    }
    let cex = counterexamples(&platform(), GUEST_NEVER_UNATTENDED, &["invoke_unattended"]).await;
    assert!(cex.is_empty(), "counterexample:\n{}", cex.join("\n"));
}

// Without the guest forbid alone, proof 3 must find a counterexample: that one policy carries it.
#[tokio::test]
#[ignore]
async fn removing_the_guest_forbid_breaks_proof_three() {
    if cvc5_missing() {
        return;
    }
    let all = platform();
    let rest = all
        .policies()
        .filter(|p| p.annotation("id") != Some("guest_never_unattended"));
    let rest = PolicySet::from_policies(rest.cloned()).unwrap();
    assert_eq!(rest.num_of_policies() + 1, all.num_of_policies());
    let cex = counterexamples(&rest, GUEST_NEVER_UNATTENDED, &["invoke_unattended"]).await;
    assert!(!cex.is_empty(), "proof 3 held without the guest forbid");
}

/// Every policy but the one with this `@id`, which must exist.
fn without(id: &str) -> PolicySet {
    let all = platform();
    let rest = all.policies().filter(|p| p.annotation("id") != Some(id));
    let rest = PolicySet::from_policies(rest.cloned()).unwrap();
    assert_eq!(rest.num_of_policies() + 1, all.num_of_policies(), "{id}");
    rest
}

#[tokio::test]
#[ignore]
async fn a_read_only_run_is_allowed_only_reads() {
    if cvc5_missing() {
        return;
    }
    let both = ["invoke", "invoke_unattended"];
    let cex = counterexamples(&platform(), READ_ONLY_RUN_ONLY_READS, &both).await;
    assert!(cex.is_empty(), "counterexample:\n{}", cex.join("\n"));
}

#[tokio::test]
#[ignore]
async fn removing_scheduled_read_only_breaks_proof_four() {
    if cvc5_missing() {
        return;
    }
    let rest = without("scheduled_read_only");
    let cex = counterexamples(&rest, READ_ONLY_RUN_ONLY_READS, &["invoke"]).await;
    assert!(!cex.is_empty(), "proof 4 held without its forbid");
}

#[tokio::test]
#[ignore]
async fn a_scheduled_run_is_unattended_beyond_reads_only_in_read_write() {
    if cvc5_missing() {
        return;
    }
    let cex = counterexamples(
        &platform(),
        SCHEDULED_UNATTENDED_ONLY_READ_WRITE,
        &["invoke_unattended"],
    )
    .await;
    assert!(cex.is_empty(), "counterexample:\n{}", cex.join("\n"));
}

#[tokio::test]
#[ignore]
async fn removing_scheduled_writes_ask_breaks_proof_five() {
    if cvc5_missing() {
        return;
    }
    let rest = without("scheduled_writes_ask");
    let cex = counterexamples(
        &rest,
        SCHEDULED_UNATTENDED_ONLY_READ_WRITE,
        &["invoke_unattended"],
    )
    .await;
    assert!(!cex.is_empty(), "proof 5 held without its forbid");
}

#[tokio::test]
#[ignore]
async fn an_unknown_run_mode_is_allowed_nothing() {
    if cvc5_missing() {
        return;
    }
    let both = ["invoke", "invoke_unattended"];
    let cex = counterexamples(&platform(), SCHEDULED_MODE_KNOWN, &both).await;
    assert!(cex.is_empty(), "counterexample:\n{}", cex.join("\n"));
}

#[tokio::test]
#[ignore]
async fn removing_scheduled_mode_known_breaks_proof_six() {
    if cvc5_missing() {
        return;
    }
    let rest = without("scheduled_mode_known");
    let cex = counterexamples(&rest, SCHEDULED_MODE_KNOWN, &["invoke"]).await;
    assert!(!cex.is_empty(), "proof 6 held without its forbid");
}

/// Each local-source property holds, and each rests on its own forbid.
#[tokio::test]
#[ignore]
async fn a_local_ai_app_answers_only_its_members_own_interactive_turn_where_allowed() {
    if cvc5_missing() {
        return;
    }
    for (property, forbid) in [
        (LOCAL_ONLY_INTERACTIVE, "local_source_interactive_only"),
        (LOCAL_ONLY_OWN_TURN, "local_source_own_turn"),
        (LOCAL_TEAM_SWITCH, "local_source_team_switch"),
        (LOCAL_SOURCE_KNOWN, "local_source_known"),
    ] {
        let cex = counterexamples(&platform(), property, &["use_model"]).await;
        assert!(
            cex.is_empty(),
            "{forbid}: counterexample:\n{}",
            cex.join("\n")
        );
        let cex = counterexamples(&without(forbid), property, &["use_model"]).await;
        assert!(!cex.is_empty(), "the property held without {forbid}");
    }
}

// A renamed or misspelled action must fail the proof, not pass it vacuously. Needs no solver.
#[tokio::test]
#[should_panic(expected = "matches no request environment")]
async fn an_unknown_action_fails_the_proof() {
    counterexamples(
        &platform(),
        NOTHING_WITHOUT_GRANT,
        &["invoke", "invoke_renamed"],
    )
    .await;
}
