import { Mic, MicOff } from 'lucide-react';

export default function RecordingMicControl({ muted, onToggle, recording = true }) {
  const available = recording && muted != null;
  const Icon = muted ? MicOff : Mic;
  return <div className="px-3 py-1">
    <button type="button" onClick={onToggle} disabled={!available} className="disabled:opacity-60 inline-flex items-center gap-2 rounded-lg border px-3 py-1 text-sm font-semibold">
      <Icon size={16} aria-hidden="true" />{available && muted ? 'Unmute recording mic' : 'Mute recording mic'}
    </button>
    <p className="mt-1 max-w-sm text-xs">{!recording ? 'Start recording to use this control. It mutes your voice in the recording only.' : !available ? 'The recorder has no microphone input to mute.' : 'Mute here to keep your voice out of the recording. Video and shared audio continue.'}</p>
  </div>;
}
