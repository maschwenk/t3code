import type { LocationContextPayload } from "@t3tools/shared/locationContext";
import { useGT } from "gt-react";
import { MapPinIcon } from "lucide-react";

import { ContextChip, ContextChipLabel } from "./ContextChip";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";

/** Where a phone was when it sent the message. */
export function LocationContextChip(props: {
  label: string;
  location: LocationContextPayload;
  copyMarkdown: string;
}) {
  const gt = useGT();
  return (
    <SharedTooltipTrigger
      render={
        <ContextChip
          kind="mention"
          tabIndex={0}
          aria-label={gt`Location: ${{ place: props.label }}`}
          data-markdown-copy={props.copyMarkdown}
        >
          <MapPinIcon />
          <ContextChipLabel>{props.label}</ContextChipLabel>
        </ContextChip>
      }
      label={
        props.location.nearestAddress ?? `${props.location.latitude}, ${props.location.longitude}`
      }
    />
  );
}
