import type { FactoryCreateProjectInput, ProjectId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { factoryDocumentFromInput } from "./factoryBoard.logic";

export interface FactoryTargetProject {
  readonly id: ProjectId;
  readonly title: string;
}

/** Starts a project from a design document. `onStart` resolves true once the server took it. */
export function FactoryStartProjectDialog(props: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly projects: ReadonlyArray<FactoryTargetProject>;
  readonly onStart: (input: FactoryCreateProjectInput) => Promise<boolean>;
}) {
  const gt = useGT();
  const [location, setLocation] = useState("");
  const [title, setTitle] = useState("");
  const [pickedProjectId, setPickedProjectId] = useState<ProjectId | null>(null);
  const [starting, setStarting] = useState(false);
  // No default: a preselected project silently sends the work to the wrong repository.
  const projectId = props.projects.find((project) => project.id === pickedProjectId)?.id ?? null;
  const document = factoryDocumentFromInput(location);
  const ready = document !== null && projectId !== null && !starting;

  const start = async () => {
    if (document === null || projectId === null || starting) return;
    setStarting(true);
    const trimmedTitle = title.trim();
    const started = await props.onStart({
      document,
      projectId,
      ...(trimmedTitle === "" ? {} : { title: trimmedTitle }),
    });
    setStarting(false);
    if (!started) return;
    setLocation("");
    setTitle("");
    setPickedProjectId(null);
    props.onOpenChange(false);
  };

  return (
    <Dialog
      open={props.open}
      onOpenChange={(open) => {
        if (!starting) props.onOpenChange(open);
      }}
    >
      <DialogPopup className="max-w-lg">
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void start();
          }}
        >
          <DialogHeader>
            <DialogTitle>
              <T>Start a factory project</T>
            </DialogTitle>
            <DialogDescription>
              <T>
                A lead agent splits the design document into tasks. You approve the split before any
                worker starts.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <label className="grid gap-1.5">
              <span className="text-xs font-medium text-foreground">
                <T>Design document</T>
              </span>
              <Input
                maxLength={2048}
                placeholder={gt`https://… or a file path on the server`}
                value={location}
                onChange={(event) => setLocation(event.target.value)}
              />
            </label>
            <div className="grid gap-1.5">
              <span className="text-xs font-medium text-foreground">
                <T context="field label, the T3 project the work lands in">Project</T>
              </span>
              {props.projects.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  <T>Add a project first: the work lands in its repository.</T>
                </p>
              ) : (
                <Select
                  value={projectId}
                  onValueChange={(value) => {
                    const picked = props.projects.find((project) => project.id === value);
                    if (picked !== undefined) setPickedProjectId(picked.id);
                  }}
                >
                  <SelectTrigger
                    size="sm"
                    className="w-full min-w-0"
                    aria-label={gt`Project the work lands in`}
                  >
                    <SelectValue>
                      {props.projects.find((project) => project.id === projectId)?.title ?? (
                        <span className="text-muted-foreground">{gt`Pick a project`}</span>
                      )}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup alignItemWithTrigger={false}>
                    {props.projects.map((project) => (
                      <SelectItem key={project.id} value={project.id}>
                        {project.title}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              )}
            </div>
            <label className="grid gap-1.5">
              <span className="text-xs font-medium text-foreground">
                <T>Title (optional)</T>
              </span>
              <Input
                maxLength={200}
                placeholder={gt`The document's name`}
                value={title}
                onChange={(event) => setTitle(event.target.value)}
              />
            </label>
          </DialogPanel>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={starting}
              onClick={() => props.onOpenChange(false)}
            >
              <T>Cancel</T>
            </Button>
            <Button type="submit" size="sm" disabled={!ready}>
              <T context="verb, starts a factory project">Start</T>
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
