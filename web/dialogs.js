import { action } from "./dom.js";
import { toast } from "./messages.js";
import { app, call, page } from "./page.js";
import { signIn } from "./sending.js";
import { t } from "./text.js";

// A dialog of the settings with the messages about its changes whose dialog is
// gone; opening it again shows how things are, so they end then.
export function createSettings(create) {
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
    isStuck: () => page.isStuck,
  });
  return {
    ...dialog,
    open(target, context) {
      if (page.ledger !== null && !page.isStuck) {
        results.forEach((item) => item.remove());
        results.clear();
        dialog.open(target, context);
      }
    },
  };
}
