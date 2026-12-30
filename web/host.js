import { action } from "./dom.js";
import { toast } from "./messages.js";
import { app, call, page } from "./page.js";
import { signIn } from "./sending.js";
import { t } from "./text.js";

// Puts a dialog into this page, which tells what became of a change once the dialog
// is gone. Opening a whole list replaces its notices. A single-item dialog clears
// only its own notice through onResult.
export function hostDialog(create, { clearOnOpen = true } = {}) {
  const results = new Map();
  const dialog = create({
    page,
    call,
    onResult(key, text, isProblem, undo) {
      results.get(key)?.remove();
      results.delete(key);

      if (text === "") {
        return;
      }

      const dismiss = () => {
        item.remove();
        results.delete(key);
      };
      const actions = undo === undefined ? [] : [action(t.undo, () => (dismiss(), undo()))];
      const item = toast(text, isProblem, actions, dismiss);
      results.set(key, item);
    },
    onStale: () => app.refresh(),
    signIn,
  });
  return {
    ...dialog,
    open(target, context) {
      if (page.ledger !== null && !page.isStuck) {
        if (clearOnOpen) {
          results.forEach((item) => item.remove());
          results.clear();
        }
        dialog.open(target, context);
      }
    },
  };
}
