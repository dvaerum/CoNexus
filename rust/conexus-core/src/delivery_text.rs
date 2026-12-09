//! Server-side text for a delivery frame (ADR-0032).
//!
//! Every frame pushed down `GET /api/<project>/delivery/stream` carries a
//! `text` field: the skinny nudge a runtime injects as-is. The AoE bridge,
//! the OpenCode plugin and the Claude Code channel all show this one
//! string, so the three stay in sync. Skinny means ids, subjects and
//! status only, never a message body (ADR-0021) -- except the first-party
//! `directive_due` / `poke_due` prompts (ADR-0026), which are rendered
//! inline.
//!
//! The wording and the pane sanitiser are a port of
//! `aoe-bridge/src/render.rs::render_skinny`, which keeps its own copy only
//! as a fallback for a server that predates this field.

use serde_json::Value;
use unicode_general_category::{get_general_category, GeneralCategory};

/// Cap on how many items are listed before summarising the rest.
const MAX_ITEMS: usize = 10;

/// Strip terminal control bytes and hidden Unicode from a user-controlled
/// string before it is interpolated into text a runtime injects into a
/// terminal pane (same rules as the AoE bridge's `sanitize_for_pane`).
///
/// A `char`-level allowlist, not an escape-sequence grammar: every C0
/// control (`< 0x20`, which also folds tab and newline so a subject cannot
/// add lines), DEL, the C1 range (the 8-bit CSI/OSC), the whole Unicode
/// `Cf` category (bidi controls, zero-width characters, BOM), U+034F
/// (CGJ) and both variation-selector blocks are dropped. A run of dropped
/// characters collapses to one space so the surrounding text stays
/// readable. Combining marks of real scripts are left alone.
fn sanitize_for_pane(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut pending_space = false;
    for ch in s.chars() {
        let cp = ch as u32;
        let is_control = cp < 0x20
            || ch == '\u{7f}'
            || (0x80..=0x9f).contains(&cp)
            || get_general_category(ch) == GeneralCategory::Format
            || ch == '\u{034f}'
            || (0xfe00..=0xfe0f).contains(&cp)
            || (0xe0100..=0xe01ef).contains(&cp);
        if is_control {
            if !out.is_empty() {
                pending_space = true;
            }
            continue;
        }
        if pending_space {
            out.push(' ');
            pending_space = false;
        }
        out.push(ch);
    }
    out
}

fn str_field<'a>(v: &'a Value, key: &str) -> &'a str {
    v.get(key).and_then(Value::as_str).unwrap_or("")
}

fn int_field(v: &Value, key: &str) -> i64 {
    v.get(key).and_then(Value::as_i64).unwrap_or(0)
}

fn items<'a>(frame: &'a Value, key: &str) -> &'a [Value] {
    frame
        .get(key)
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[])
}

/// Render one frame to the text a runtime shows. Pure.
pub fn render_text(frame: &Value) -> String {
    let reason = str_field(frame, "reason");
    if reason == "directive_due" || reason == "poke_due" {
        let prompt = frame
            .pointer("/directive/data/prompt")
            .and_then(Value::as_str)
            .map(sanitize_for_pane)
            .unwrap_or_default();
        let headline = if reason == "poke_due" {
            "Directive"
        } else {
            "Scheduled directive due"
        };
        return format!("[conexus delivery] {headline}: {prompt}");
    }

    let unread_count = int_field(frame, "unread_count");
    let task_count = int_field(frame, "task_count");
    let headline = match reason {
        "unread_messages" => format!("{unread_count} unread message(s) waiting."),
        "unfinished_tasks" => format!("{task_count} open task(s) assigned to you."),
        "unassigned_tasks" => format!(
            "{} unassigned open task(s) in the pool.",
            int_field(frame, "unassigned_count")
        ),
        _ => format!("{unread_count} unread message(s), {task_count} open task(s)."),
    };
    let mut lines = vec![format!("[conexus delivery] {headline}")];

    let messages = items(frame, "unread_messages");
    if !messages.is_empty() {
        lines.push("Unread messages (call get_agent_messages to read the body):".to_string());
        for m in messages.iter().take(MAX_ITEMS) {
            lines.push(format!(
                "  - #{} from {}: {}",
                sanitize_for_pane(str_field(m, "message_id")),
                sanitize_for_pane(str_field(m, "sender_id")),
                sanitize_for_pane(str_field(m, "subject")),
            ));
        }
        if messages.len() > MAX_ITEMS {
            lines.push(format!("  … and {} more", messages.len() - MAX_ITEMS));
        }
    }

    let tasks = items(frame, "open_tasks");
    if !tasks.is_empty() {
        lines.push("Open tasks (call view_tasks for details):".to_string());
        for t in tasks.iter().take(MAX_ITEMS) {
            lines.push(format!(
                "  - {} [{}]: {}",
                sanitize_for_pane(str_field(t, "task_id")),
                sanitize_for_pane(str_field(t, "status")),
                sanitize_for_pane(str_field(t, "title")),
            ));
        }
        if tasks.len() > MAX_ITEMS {
            lines.push(format!("  … and {} more", tasks.len() - MAX_ITEMS));
        }
    }

    lines.push(
        "(Fallback nudge — act via your conexus tools; this marks nothing read or done.)"
            .to_string(),
    );
    lines.join("\n")
}

/// Return `frame` with a `text` field added (an existing `text` is kept).
pub fn with_text(mut frame: Value) -> Value {
    if let Value::Object(map) = &mut frame {
        if !map.contains_key("text") {
            let text = render_text(&Value::Object(map.clone()));
            map.insert("text".to_string(), Value::String(text));
        }
    }
    frame
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn unread_messages_list_ids_senders_and_subjects() {
        let f = json!({"type":"delivery","reason":"unread_messages","unread_count":2,"task_count":0,
            "unread_messages":[
              {"message_id":"m1","sender_id":"alice","subject":"deploy done"},
              {"message_id":"m2","sender_id":"bob","subject":"review please"}],
            "open_tasks":[]});
        let out = render_text(&f);
        assert!(
            out.starts_with("[conexus delivery] 2 unread message(s) waiting."),
            "{out}"
        );
        assert!(out.contains("  - #m1 from alice: deploy done"));
        assert!(out.contains("  - #m2 from bob: review please"));
        assert!(out.contains("get_agent_messages"));
        assert!(out.ends_with("this marks nothing read or done.)"));
    }

    #[test]
    fn open_tasks_list_id_status_and_title() {
        let f = json!({"reason":"unfinished_tasks","unread_count":0,"task_count":1,
            "open_tasks":[{"task_id":"t9","title":"ship it","status":"in_progress"}]});
        let out = render_text(&f);
        assert!(out.contains("1 open task(s) assigned to you."));
        assert!(out.contains("  - t9 [in_progress]: ship it"));
        assert!(out.contains("view_tasks"));
    }

    #[test]
    fn unassigned_uses_its_own_count() {
        let f = json!({"reason":"unassigned_tasks","unassigned_count":4});
        assert!(render_text(&f).contains("4 unassigned open task(s) in the pool."));
    }

    #[test]
    fn an_unknown_reason_gets_the_combined_headline() {
        let f = json!({"reason":"something_new","unread_count":3,"task_count":2});
        assert!(render_text(&f).contains("3 unread message(s), 2 open task(s)."));
    }

    #[test]
    fn directive_due_renders_its_prompt_inline() {
        let f = json!({"reason":"directive_due","directive":{"data":{"prompt":"run the nightly check"}}});
        assert_eq!(
            render_text(&f),
            "[conexus delivery] Scheduled directive due: run the nightly check"
        );
    }

    #[test]
    fn poke_due_uses_the_directive_headline() {
        let f = json!({"reason":"poke_due","directive":{"data":{"prompt":"status?"}}});
        assert_eq!(render_text(&f), "[conexus delivery] Directive: status?");
    }

    #[test]
    fn lists_are_capped_with_a_remainder_line() {
        let msgs: Vec<_> = (0..13)
            .map(|i| json!({"message_id":format!("m{i}"),"sender_id":"a","subject":"s"}))
            .collect();
        let f = json!({"reason":"unread_messages","unread_count":13,"unread_messages":msgs});
        let out = render_text(&f);
        assert!(out.contains("#m9 from"));
        assert!(!out.contains("#m10 from"));
        assert!(out.contains("  … and 3 more"));
    }

    #[test]
    fn terminal_control_and_hidden_unicode_never_reach_the_text() {
        let evil = "a\u{1b}[31mb\u{202e}c\u{200b}d\u{034f}e\u{fe0f}f\ng\u{9b}h";
        let f = json!({"reason":"unread_messages","unread_count":1,
            "unread_messages":[{"message_id":"m1","sender_id":"x","subject":evil}]});
        let out = render_text(&f);
        for bad in [
            '\u{1b}', '\u{202e}', '\u{200b}', '\u{034f}', '\u{fe0f}', '\u{9b}',
        ] {
            assert!(!out.contains(bad), "{bad:?} leaked: {out:?}");
        }
        assert!(out.contains("a [31mb c d e f g h"), "{out:?}");
        assert_eq!(
            out.lines().count(),
            4,
            "a subject must not add lines: {out:?}"
        );
    }

    #[test]
    fn with_text_adds_the_field_and_keeps_the_rest() {
        let f = with_text(json!({"reason":"poke_due","directive":{"data":{"prompt":"hi"}}}));
        assert_eq!(f["reason"], "poke_due");
        assert_eq!(f["text"], "[conexus delivery] Directive: hi");
    }

    #[test]
    fn with_text_does_not_overwrite_an_existing_text() {
        let f = with_text(json!({"reason":"poke_due","text":"keep me"}));
        assert_eq!(f["text"], "keep me");
    }
}
