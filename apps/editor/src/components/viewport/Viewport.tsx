import { useEffect, useRef } from 'react';
import { subscribeClipPreview } from '../../playback/clipPreview';
import { subscribePlayback } from '../../playback/playback';
import { openDialog, pickFromViewport, setCamera } from '../../state/actions';
import { startUp } from '../../state/sceneLoader';
import { useEditor, type EditorState } from '../../state/store';
import { SceneRenderer } from '../../viewport/SceneRenderer';
import { PanelState } from '../../ui';
import { ViewFlagBar } from './ViewFlagBar';

/** The state the renderer draws from. Other changes, like status text or typing in a search, don't redraw. */
const DRAWN: (keyof EditorState)[] = ['scene', 'cam', 'view', 'filters', 'sel', 'hidden', 'frozen'];

function setMeshProgress(loaded: number, total: number, failed: number) {
  useEditor.getState().update((s) => {
    s.meshProgress = { loaded, total, failed };
  });
}

export function Viewport() {
  const hostRef = useRef<HTMLDivElement>(null);
  const statsRef = useRef<HTMLDivElement>(null);
  const loadingScene = useEditor((s) => s.loadingScene);
  const hasScene = useEditor((s) => !!s.scene);
  const progress = useEditor((s) => s.meshProgress);
  const server = useEditor((s) => s.server);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const renderer = new SceneRenderer(host, {
      onCamera: setCamera,
      onPick: pickFromViewport,
      onMeshProgress: setMeshProgress,
      onStats: (text) => {
        if (statsRef.current) statsRef.current.textContent = text;
      },
      onMessage: (message) => useEditor.getState().status(message),
    });
    renderer.update(useEditor.getState());
    const unsubscribe = useEditor.subscribe((state, prev) => {
      if (DRAWN.some((key) => state[key] !== prev[key])) renderer.update(state);
    });
    const stopPlayback = subscribePlayback((view, changed) => renderer.setPlayback(view, changed));
    const stopPreview = subscribeClipPreview((node, skins) => renderer.setSkinPose(node, skins));
    return () => {
      unsubscribe();
      stopPlayback();
      stopPreview();
      renderer.dispose();
    };
  }, []);

  const loadingModels = progress && progress.loaded < progress.total;

  return (
    <div className="viewport-frame bevel-in">
      <ViewFlagBar />
      {/* Focusable so Alt+1 can bring the keyboard here; camera keys will listen on it. */}
      <div
        className="viewport-canvas"
        ref={hostRef}
        data-testid="viewport"
        role="application"
        aria-label="3D view"
        // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- an application region handles its own keys
        tabIndex={0}
      >
        {(loadingScene || loadingModels) && (
          <div className="viewport-banner">
            {loadingScene ? `Opening ${loadingScene}…` : `Loading models ${progress!.loaded} / ${progress!.total}`}
          </div>
        )}
        {!loadingScene && !loadingModels && !!progress?.failed && (
          <div className="viewport-banner warning" role="status">
            {progress.failed} of {progress.total} models couldn't be read
          </div>
        )}
        {!hasScene && !loadingScene && (
          <div className="viewport-empty">
            {server === 'unreachable' ? (
              <PanelState
                variant="offline"
                title="The editor server isn't running"
                message="Start the editor again with start.bat, then try again."
                action={{ label: 'Try Again', onClick: () => void startUp() }}
              />
            ) : (
              <PanelState
                variant="empty"
                title="No scene open"
                message="Open a mission scene to see it here."
                action={{ label: 'Open Scene…', onClick: () => openDialog('sceneOpen') }}
              />
            )}
          </div>
        )}
        <div className="hud" ref={statsRef} />
      </div>
    </div>
  );
}
