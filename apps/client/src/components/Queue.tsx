import React from "react";
import { cn } from "@/lib/utils";
import { useCanMutate, useGlobalStore } from "@/store/global";
import { sendWSRequest } from "@/utils/ws";
import { ClientActionEnum } from "@beatsync/shared";
import { AnimatePresence, motion } from "motion/react";
import LoadDefaultTracksButton from "./LoadDefaultTracksButton";
import {
  closestCenter,
  DndContext,
  DragEndEvent,
  MouseSensor,
  TouchSensor,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { arrayMove, SortableContext, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { restrictToVerticalAxis, restrictToWindowEdges } from "@dnd-kit/modifiers";
import { QueueSortableItem } from "./QueueSortableItem";

export const Queue = ({ className, ...rest }: React.ComponentProps<"div">) => {
  const audioSources = useGlobalStore((state) => state.audioSources);
  const isInitingSystem = useGlobalStore((state) => state.isInitingSystem);
  const broadcastReorder = useGlobalStore((state) => state.broadcastReorder);
  const searchSource = useGlobalStore((state) => state.searchSource);
  const socket = useGlobalStore((state) => state.socket);
  const canMutate = useCanMutate();

  const showYouTubeQueue = searchSource === "youtube";
  const visibleAudioSources = audioSources.filter((sourceState) => {
    const source = sourceState.source;
    const isYouTube = source.provider === "youtube" || source.url.includes("___yt-");
    return showYouTubeQueue ? isYouTube : !isYouTube;
  });
  const hasAnyTracks = audioSources.length > 0;
  const hasVisibleTracks = visibleAudioSources.length > 0;

  React.useEffect(() => {
    if (showYouTubeQueue || !canMutate || !socket || isInitingSystem || hasVisibleTracks) return;

    sendWSRequest({
      ws: socket,
      request: { type: ClientActionEnum.enum.LOAD_DEFAULT_TRACKS },
    });
  }, [canMutate, hasVisibleTracks, isInitingSystem, showYouTubeQueue, socket]);

  const sensors = useSensors(
    useSensor(MouseSensor),
    useSensor(TouchSensor, {
      activationConstraint: {
        delay: 250,
        tolerance: 5,
      },
    })
  );

  function handleDragEnd(event: DragEndEvent): void {
    if (!canMutate) return;
    const { active, over } = event;
    if (!over) return;
    if (active.id !== over.id) {
      const oldIndex = visibleAudioSources.findIndex((src) => src.source.url === active.id);
      const newIndex = visibleAudioSources.findIndex((src) => src.source.url === over.id);
      const reorderedVisible = arrayMove(visibleAudioSources, oldIndex, newIndex);
      let visibleIndex = 0;
      const newAudioSources = audioSources.map((sourceState) => {
        const source = sourceState.source;
        const isYouTube = source.provider === "youtube" || source.url.includes("___yt-");
        if (showYouTubeQueue ? isYouTube : !isYouTube) {
          return reorderedVisible[visibleIndex++] ?? sourceState;
        }
        return sourceState;
      });

      const modified = newAudioSources.map((it) => it.source);
      broadcastReorder(modified);
    }
  }

  return (
    <div className={cn("", className)} {...rest}>
      {/* <h2 className="text-xl font-bold mb-2 select-none">Beatsync</h2> */}
      <div className="space-y-1">
        {hasVisibleTracks ? (
          canMutate ? (
            <DndContext
              sensors={sensors}
              onDragEnd={handleDragEnd}
              collisionDetection={closestCenter}
              modifiers={[restrictToVerticalAxis, restrictToWindowEdges]}
            >
              <SortableContext
                items={visibleAudioSources.map((src) => src.source.url)}
                strategy={verticalListSortingStrategy}
              >
                <AnimatePresence initial={true}>
                  {/* Ensure keys are stable and unique even if duplicates attempted */}
                  {visibleAudioSources.map((sourceState, index) => {
                    return (
                      <QueueSortableItem
                        key={sourceState.source.url}
                        id={sourceState.source.url}
                        sourceState={sourceState}
                        index={index}
                        canMutate={canMutate}
                      />
                    );
                  })}
                </AnimatePresence>
              </SortableContext>
            </DndContext>
          ) : (
            <AnimatePresence initial={true}>
              {/* Read-only view for non-admins */}
              {visibleAudioSources.map((sourceState, index) => {
                return (
                  <QueueSortableItem
                    key={sourceState.source.url}
                    id={sourceState.source.url}
                    sourceState={sourceState}
                    index={index}
                    canMutate={canMutate}
                  />
                );
              })}
            </AnimatePresence>
          )
        ) : (
          <motion.div
            initial={{ opacity: 0, scale: 0.98 }}
            animate={{ opacity: 1, scale: 1 }}
            transition={{ duration: 0.2, ease: "easeOut" }}
            className="w-full text-center text-neutral-300 select-none flex flex-col items-center justify-center gap-3"
          >
            {isInitingSystem ? (
              "Loading tracks..."
            ) : showYouTubeQueue ? (
              <div className="text-sm text-neutral-400">
                {hasAnyTracks ? "No YouTube tracks in this room" : "Search YouTube to build this room queue"}
              </div>
            ) : canMutate ? (
              <>
                <div className="text-sm text-neutral-400">Loading library tracks...</div>
                <LoadDefaultTracksButton />
              </>
            ) : (
              "No tracks available"
            )}
          </motion.div>
        )}
      </div>
    </div>
  );
};
