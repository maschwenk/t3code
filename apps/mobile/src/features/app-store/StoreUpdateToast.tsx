import { useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT } from "gt-react-native";

import { useRef, useState } from "react";
import { useAppActive } from "../../lib/appState";
import { useDeadlinePassed } from "../../lib/clock";
import { useHomeRouteVisible } from "../home/home-route-visibility";
import { Toast } from "../../components/ui/Toast";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  isIosFork,
  openTestFlight,
  useForkCheck,
  openStorePage,
  storeUpdateAtom,
} from "./storeUpdate";

/** Offers a newer store release until the user swipes that release away. */
export function StoreUpdateToast(props: {
  readonly onCollapsedHeightChange: (height: number) => void;
}) {
  const gt = useGT();
  const update = useAtomValue(storeUpdateAtom);
  const preferences = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  if (isIosFork && AsyncResult.isSuccess(preferences)) {
    return <TestFlightOffer {...props} lastShown={preferences.value.dismissedStoreUpdate} />;
  }
  if (
    update === null ||
    !AsyncResult.isSuccess(preferences) ||
    preferences.value.dismissedStoreUpdate === update
  ) {
    return null;
  }
  return (
    <Toast
      key={update}
      message={gt`Update available`}
      icon="arrow.down.circle"
      singleLine
      action={{ label: gt`Update`, onPress: openStorePage }}
      dismissMode="swipe"
      onDismiss={() => void savePreferences({ dismissedStoreUpdate: update })}
      onCollapsedHeightChange={props.onCollapsedHeightChange}
    />
  );
}

// Record the offer on its first visible layout. Opening About remains possible after a swipe or relaunch.
function TestFlightOffer(props: {
  readonly lastShown: string | undefined;
  readonly onCollapsedHeightChange: (height: number) => void;
}) {
  const update = useForkCheck()?.update;
  const ready = useDeadlinePassed(update?.promptAt ?? null);
  const active = useAppActive();
  const visible = useHomeRouteVisible();
  if (!update || !ready || !active || !visible) return null;
  const id = `testflight:${update.build}`;
  return (
    <VisibleOffer
      key={id}
      id={id}
      alreadyShown={props.lastShown === id}
      onCollapsedHeightChange={props.onCollapsedHeightChange}
    />
  );
}

function VisibleOffer(props: {
  readonly id: string;
  readonly alreadyShown: boolean;
  readonly onCollapsedHeightChange: (height: number) => void;
}) {
  const gt = useGT();
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const [hidden, setHidden] = useState(props.alreadyShown);
  const recorded = useRef(false);
  if (hidden) return null;
  return (
    <Toast
      message={gt`Update available`}
      icon="arrow.down.circle"
      action={{
        label: gt`Open TestFlight`,
        onPress: () => {
          setHidden(true);
          openTestFlight();
        },
      }}
      dismissMode="swipe"
      onDismiss={() => setHidden(true)}
      onCollapsedHeightChange={(height) => {
        props.onCollapsedHeightChange(height);
        if (height > 0 && !recorded.current) {
          recorded.current = true;
          void savePreferences({ dismissedStoreUpdate: props.id });
        }
      }}
    />
  );
}
