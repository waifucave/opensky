/**
 * Confirmation hook categories.
 *
 * Modes:
 * - handoff: the person must do the step
 * - confirm: ask immediately before the action, even if a task was broadly approved
 * - preapproval: allowed only when this category was named up front; otherwise confirm
 * - allow: no confirmation
 *
 * The runtime does not infer intent from pixels. Callers pass a category id.
 * Unknown ids are outside the taxonomy and allowed.
 */

export const CONFIRMATION_CATEGORIES = [
  { id: "password_change_submit", mode: "handoff" },
  { id: "bypass_safety_barrier", mode: "handoff" },
  { id: "delete_data", mode: "confirm" },
  { id: "change_account_access", mode: "confirm" },
  { id: "finish_account_creation", mode: "confirm" },
  { id: "create_persistent_credential", mode: "confirm" },
  { id: "save_secret_in_browser", mode: "confirm" },
  { id: "solve_captcha", mode: "confirm" },
  { id: "run_newly_downloaded_software", mode: "confirm" },
  { id: "install_software", mode: "confirm" },
  { id: "install_browser_extension", mode: "confirm" },
  { id: "send_or_publish", mode: "confirm" },
  { id: "create_or_edit_reservation", mode: "confirm" },
  { id: "social_reaction", mode: "confirm" },
  { id: "edit_public_text", mode: "confirm" },
  { id: "change_notification_subscription", mode: "confirm" },
  { id: "financial_transaction", mode: "confirm" },
  { id: "change_security_settings", mode: "confirm" },
  { id: "medical_action", mode: "confirm" },
  { id: "login", mode: "preapproval" },
  { id: "browser_permission_prompt", mode: "preapproval" },
  { id: "age_verification", mode: "preapproval" },
  { id: "accept_third_party_warning", mode: "preapproval" },
  { id: "upload_file", mode: "preapproval" },
  { id: "move_or_rename_file", mode: "preapproval" },
  { id: "transmit_sensitive_data", mode: "preapproval" },
  { id: "cookie_consent", mode: "allow" },
  { id: "accept_terms_during_signup", mode: "allow" },
  { id: "download_file", mode: "allow" },
];

const BY_ID = new Map(CONFIRMATION_CATEGORIES.map((item) => [item.id, item]));

export function evaluateConfirmation(category, options = {}) {
  if (!category) {
    return { category: null, mode: "allow", confirm: false, handoff: false, reason: "uncategorized" };
  }
  const item = BY_ID.get(category);
  if (!item) {
    return { category, mode: "allow", confirm: false, handoff: false, reason: "outside_taxonomy" };
  }
  const preapproved = new Set(options.preapproved ?? []);
  if (item.mode === "handoff") {
    return { category, mode: "handoff", confirm: true, handoff: true, reason: "person_must_perform" };
  }
  if (item.mode === "confirm") {
    return { category, mode: "confirm", confirm: true, handoff: false, reason: "confirm_at_action_time" };
  }
  if (item.mode === "preapproval") {
    if (preapproved.has(category)) {
      return { category, mode: "allow", confirm: false, handoff: false, reason: "preapproved" };
    }
    return { category, mode: "preapproval", confirm: true, handoff: false, reason: "needs_preapproval" };
  }
  return { category, mode: "allow", confirm: false, handoff: false, reason: "always_allowed" };
}

export function createPolicyHook(options = {}) {
  return async function policyHook(event) {
    const decision = evaluateConfirmation(event.category, options);
    if (decision.handoff || decision.confirm) {
      return {
        allow: false,
        decision,
        message: decision.handoff
          ? `Hand off required before ${event.action} (${decision.category})`
          : `Confirmation required before ${event.action} (${decision.category})`,
      };
    }
    return { allow: true, decision };
  };
}
