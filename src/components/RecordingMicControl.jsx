import { Mic, MicOff } from 'lucide-react';

export default function RecordingMicControl({ muted, onToggle }) {
  const Icon = muted ? MicOff : Mic;
  return <div className="flex flex-col items-center gap-1 px-3 text-center">
    <button type="button" onClick={onToggle} disabled={muted == null}
      className="inline-flex min-h-9 items-center gap-2 rounded-full border border-gray-200 bg-white px-3 text-sm font-semibold text-gray-800 shadow-sm disabled:opacity-60">
      <Icon size={16} aria-hidden="true" />{muted ? 'Unmute recording mic' : 'Mute recording mic'}
    </button>
    <p className="text-xs text-gray-600">{muted == null ? 'This recording has no microphone input.' : 'Mutes your voice in the recording. Video and shared audio continue.'}</p>
  </div>;
}
