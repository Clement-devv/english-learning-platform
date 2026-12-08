import { Mic, MicOff } from 'lucide-react';

export default function RecordingMicControl({ muted, onToggle }) {
  if (muted == null) return null;
  const Icon = muted ? MicOff : Mic;
  return <div className="px-3 py-1">
    <button type="button" onClick={onToggle} className="inline-flex items-center gap-2 rounded-lg border px-3 py-1 text-sm font-semibold">
      <Icon size={16} aria-hidden="true" />{muted ? 'Unmute recording mic' : 'Mute recording mic'}
    </button>
    <p className="mt-1 max-w-sm text-xs">Meeting mute and recording mute work separately. Mute here to keep your voice out of the recording while video and shared audio continue.</p>
  </div>;
}
