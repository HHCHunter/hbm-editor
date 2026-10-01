import { useMemo, useState, useSyncExternalStore } from 'react';
import { chooseBaseClip, previewProblem, previewState, startClipPreview, stopClipPreview, subscribePreviewState } from '../playback/clipPreview';
import { ALL_STATE_GROUPS, STATE_GROUPS } from '@hbm/sim';
import type { AnimationClipDTO, SceneAnimationsDTO } from '@hbm/protocol';
import { getSceneAnimations } from '../api/endpoints';
import { useAsync } from '../hooks/useAsync';
import { useEditor } from '../state/store';
import { Button, DataTable, PanelState, SearchField, type Column } from '../ui';
import { BrowserSplit } from './BrowserSplit';
import { NodeLinkList } from './NodeLinkList';

const ROOT_TRACK = 0x38;
/** Users listed per collection; the rest are counted. */
const USERS_SHOWN = 50;

/** The clip's decoding path, as its flags select it. */
function clipKind(clip: AnimationClipDTO): string {
  const kinds: string[] = [];
  if (clip.mask & 0x4) kinds.push('human state');
  if (clip.mask & 0x2) kinds.push('bone rotations');
  if (clip.mask & 0x20) kinds.push('pose');
  return kinds.join(' + ') || 'none';
}

/** The parts of the body a human-state clip drives, from its group mask. */
function stateGroups(clip: AnimationClipDTO): string[] {
  return STATE_GROUPS.filter((g) => clip.states & g.bit).map((g) => g.name);
}

/** True when the clip drives only part of the body, so the rest is whatever else is playing. */
const isPartial = (clip: AnimationClipDTO) => Boolean(clip.mask & 0x4) && (clip.states & ALL_STATE_GROUPS) !== ALL_STATE_GROUPS;

/** "anim:Male_Reg/Male_Reg_Run#Run_Backward" → collection "Male_Reg", clip "Run_Backward". */
function splitName(name: string): { collection: string; clip: string } {
  const m = /^anim:([^/]*)\/(?:[^#]*#)?(.*)$/.exec(name);
  return m ? { collection: m[1]!, clip: m[2]! } : { collection: '', clip: name };
}

const seconds = (c: AnimationClipDTO) => c.frames / Math.max(1, c.fps);

const COLUMNS: Column<AnimationClipDTO>[] = [
  { id: 'collection', header: 'Collection', width: 10, sortValue: (c) => splitName(c.name).collection, cell: (c) => splitName(c.name).collection },
  { id: 'clip', header: 'Clip', sortValue: (c) => splitName(c.name).clip, cell: (c) => <span title={c.name}>{splitName(c.name).clip}</span> },
  { id: 'frames', header: 'Frames', width: 5, align: 'end', sortValue: (c) => c.frames, cell: (c) => c.frames },
  { id: 'seconds', header: 'Seconds', width: 5.5, align: 'end', sortValue: seconds, cell: (c) => seconds(c).toFixed(2) },
  { id: 'data', header: 'Data', width: 11, sortValue: clipKind, cell: clipKind },
  {
    id: 'body',
    header: 'Drives',
    width: 8,
    sortValue: (c) => (c.mask & 0x4 ? stateGroups(c).length : 0),
    cell: (c) => (!(c.mask & 0x4) ? '—' : isPartial(c) ? <span title={stateGroups(c).join(', ')}>{stateGroups(c).length} of 9</span> : 'whole body'),
  },
];

function PreviewControls({ clip, data }: { clip: AnimationClipDTO; data: SceneAnimationsDTO }) {
  const selected = useEditor((s) => (s.sel.length === 1 ? s.sel[0]! : null));
  const playing = useSyncExternalStore(subscribePreviewState, previewState);
  const problem = useEditor(() => previewProblem(clip, selected));
  const thisClip = playing?.clip === clip.index;
  return (
    <div className="preview-controls">
      {thisClip ? (
        <Button onClick={stopClipPreview}>Stop</Button>
      ) : (
        <Button
          aria-disabled={problem ? true : undefined}
          onClick={() => void (problem ? useEditor.getState().status(problem) : startClipPreview(clip, selected!, data.boneNames, data.clips, data.poseNames))}
        >
          Play on Selection
        </Button>
      )}
      {problem && !thisClip && <span className="list-meta">{problem}</span>}
    </div>
  );
}

/** What a partial clip leaves to whatever is underneath, and what the preview puts there. */
function PartialNote({ clip, data }: { clip: AnimationClipDTO; data: SceneAnimationsDTO }) {
  const missing = STATE_GROUPS.filter((g) => !(clip.states & g.bit))
    .map((g) => g.name)
    .join(', ');
  const base = chooseBaseClip(clip, data.clips);
  return (
    <>
      This clip drives only part of the body; another clip holds {missing}. The preview plays it over{' '}
      {base ? <strong>{base.name.replace(/^.*#/, '')}</strong> : 'nothing, since this collection has no whole-body clip'}.
    </>
  );
}

function ClipDetail({ clip, data, onBack }: { clip: AnimationClipDTO; data: SceneAnimationsDTO; onBack: () => void }) {
  return (
    <section className="side-detail bevel-in" aria-label={`Clip ${clip.name}`}>
      <Button variant="link" onClick={onBack}>
        ‹ All collections
      </Button>
      <h3 className="tex-title">{clip.name}</h3>
      <PreviewControls clip={clip} data={data} />
      <dl className="kv">
        <dt>Length</dt>
        <dd>
          {clip.frames} frames at {clip.fps} fps ({seconds(clip).toFixed(2)} s)
        </dd>
        <dt>Data</dt>
        <dd>{clipKind(clip)}</dd>
        <dt>Blend frames</dt>
        <dd>{clip.blendFrames}</dd>
        <dt>Flags</dt>
        <dd className="mono">0x{clip.mask.toString(16).toUpperCase()}</dd>
      </dl>
      {clip.mask & 0x4 ? (
        <>
          <dl className="kv">
            <dt>Drives</dt>
            <dd>{stateGroups(clip).join(', ') || 'nothing'}</dd>
          </dl>
          <p className="browser-summary">
            {isPartial(clip) ? <PartialNote clip={clip} data={data} /> : "Human-state channels drive the body: the game fits them onto each character's own skeleton, arms and legs included."}
          </p>
        </>
      ) : null}
      <h4 className="group-hdr">Bones ({clip.boneIds.length})</h4>
      <ul className="side-list">
        {clip.boneIds.map((id) => (
          <li key={id} className="list-item">
            <span className="grow">{data.boneNames[id] ?? `Bone ${id}`}</span>
            <span className="list-meta">{id === ROOT_TRACK ? 'root track' : `#${id}`}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Collections({ data }: { data: SceneAnimationsDTO }) {
  return (
    <section className="side-detail bevel-in" aria-label="Animation collections">
      <h3 className="tex-title">Collections ({data.collections.length})</h3>
      <div className="side-scroll">
        {data.collections.map((c) => (
          <NodeLinkList
            key={c.name}
            label={`${c.name.replace(/^anmcol:animationdatabase#/, '')} · ${c.users.length} object(s)`}
            nodes={c.users}
            limit={USERS_SHOWN}
          />
        ))}
      </div>
    </section>
  );
}

export function AnimationBrowser() {
  const sceneId = useEditor((s) => s.scene?.id ?? null);
  const data = useAsync(sceneId ? () => getSceneAnimations(sceneId) : null, [sceneId]);
  const [filter, setFilter] = useState('');
  const [chosen, setChosen] = useState<number | null>(null);

  const shown = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return (data.value?.clips ?? []).filter((c) => !q || c.name.toLowerCase().includes(q));
  }, [data.value, filter]);
  const clip = data.value?.clips[chosen ?? -1] ?? null;

  if (!sceneId) return <PanelState variant="empty" title="No scene open" message="Open a scene to browse its animations." />;

  return (
    <div className="browser">
      <div className="browser-bar">
        <SearchField
          label="Filter clips"
          placeholder="Filter clips by name"
          value={filter}
          onChange={setFilter}
          count={data.value ? `${shown.length} of ${data.value.clips.length} clips` : undefined}
        />
      </div>
      <p className="browser-summary">Select an object with a skeleton, then play a clip on it. Blending between clips isn&apos;t simulated yet.</p>
      <BrowserSplit
        id="animations.detail"
        label="Resize the clip details"
        start={
          <>
            {data.status === 'loading' && <PanelState variant="loading" title="Reading animations…" />}
            {data.status === 'error' && <PanelState variant="error" title="Couldn't read this scene's animations" message={data.error} />}
            {data.value && (
              <DataTable
                label="Animation clips"
                className="browser-table"
                columns={COLUMNS}
                rows={shown}
                rowKey={(c) => c.index}
                selectedKey={chosen}
                onSelect={setChosen}
                emptyState={
                  <PanelState
                    variant="empty"
                    layout="inline"
                    title={filter ? `No clips match “${filter}”` : 'This scene has no clips'}
                    action={filter ? { label: 'Clear Filter', onClick: () => setFilter('') } : undefined}
                  />
                }
              />
            )}
          </>
        }
        end={data.value && (clip ? <ClipDetail key={clip.index} clip={clip} data={data.value} onBack={() => setChosen(null)} /> : <Collections data={data.value} />)}
      />
    </div>
  );
}
