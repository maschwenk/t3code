import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { NextStepPillsRow } from "./NextStepPillsRow";

const pills = [
  { label: "Push and open draft PR", message: "push and open a draft pr", detail: "Pushes." },
  { label: "Show me the diff", message: "show me the diff first", detail: "Shows it." },
];

function Composer({
  onSend,
  onEdit,
}: {
  readonly onSend: (pill: (typeof pills)[number]) => void;
  readonly onEdit: (pill: (typeof pills)[number]) => void;
}) {
  return (
    <div>
      <form>
        <NextStepPillsRow
          pills={pills}
          showSettle
          showSnooze
          onSend={onSend}
          onEdit={onEdit}
          onSettle={() => {}}
          onSnooze={() => {}}
        />
        <textarea aria-label="Message" />
      </form>
      <textarea aria-label="Other composer" />
    </div>
  );
}

it("sends a clicked pill, edits an Option-clicked one, and picks with Option and a digit only from its own composer", async () => {
  const onSend = vi.fn();
  const onEdit = vi.fn();
  await using screen = await render(<Composer onSend={onSend} onEdit={onEdit} />, {
    router: false, // The row has no links or routes.
  });

  await userEvent.click(screen.getByRole("button", { name: "Push and open draft PR" }));
  expect(onSend).toHaveBeenLastCalledWith(pills[0]);

  await userEvent.keyboard("{Alt>}");
  await userEvent.click(screen.getByRole("button", { name: "Show me the diff" }));
  await userEvent.keyboard("{/Alt}");
  expect(onEdit).toHaveBeenCalledExactlyOnceWith(pills[1]);

  await userEvent.click(screen.getByRole("textbox", { name: "Message" }));
  await userEvent.keyboard("{Alt>}2{/Alt}");
  expect(onSend).toHaveBeenLastCalledWith(pills[1]);
  expect(onSend).toHaveBeenCalledTimes(2);

  await userEvent.click(screen.getByRole("textbox", { name: "Other composer" }));
  await userEvent.keyboard("{Alt>}1{/Alt}");
  expect(onSend).toHaveBeenCalledTimes(2);

  expect(screen.getByRole("button", { name: "Settle" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Snooze until tomorrow" })).toBeTruthy();
});
