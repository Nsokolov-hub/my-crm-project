import type { CallSignal } from './chatCallApi';

type AudioPeerOptions = {
  microphone: MediaStream;
  iceServers: RTCIceServer[];
  send: (signal: CallSignal) => Promise<unknown>;
  onAudio: (stream: MediaStream) => void;
  onState: (state: RTCPeerConnectionState) => void;
  onFailure: (error: unknown) => void;
};

export function createAudioPeer({
  microphone,
  iceServers,
  send,
  onAudio,
  onState,
  onFailure,
}: AudioPeerOptions) {
  const peer = new RTCPeerConnection({ iceServers });
  const pendingLocalIce: RTCIceCandidateInit[] = [];
  const pendingRemoteIce: RTCIceCandidateInit[] = [];
  let descriptionSent = false;
  let closed = false;
  let sending = Promise.resolve<unknown>(undefined);

  function post(signal: CallSignal) {
    sending = sending.then(() => (closed ? undefined : send(signal)));
    return sending;
  }

  peer.onicecandidate = ({ candidate }) => {
    if (!candidate || closed) return;
    const data = candidate.toJSON();
    if (!descriptionSent) pendingLocalIce.push(data);
    else void post({ kind: 'ice', data }).catch(onFailure);
  };
  peer.ontrack = ({ streams, track }) => {
    if (track.kind === 'audio' && !closed) onAudio(streams[0] ?? new MediaStream([track]));
  };
  peer.onconnectionstatechange = () => {
    if (!closed) onState(peer.connectionState);
  };
  try {
    for (const track of microphone.getAudioTracks()) peer.addTrack(track, microphone);
  } catch (error) {
    peer.close();
    throw error;
  }

  async function describe(kind: 'offer' | 'answer') {
    if (closed) return;
    const description = kind === 'offer' ? await peer.createOffer() : await peer.createAnswer();
    if (closed) return;
    await peer.setLocalDescription(description);
    const sdp = peer.localDescription?.sdp;
    if (!sdp) throw new Error('Браузер не сформировал описание аудиосоединения.');
    const signal: CallSignal =
      kind === 'offer' ? { kind, data: { type: kind, sdp } } : { kind, data: { type: kind, sdp } };
    await post(signal);
    descriptionSent = true;
    for (const data of pendingLocalIce.splice(0)) await post({ kind: 'ice', data });
  }

  async function receive(signal: CallSignal) {
    if (closed) return;
    if (signal.kind === 'ice') {
      if (peer.remoteDescription) await peer.addIceCandidate(signal.data);
      else pendingRemoteIce.push(signal.data);
      return;
    }
    const { type, sdp } = signal.data;
    // The final SDP line must have a terminator in browsers with a strict parser.
    await peer.setRemoteDescription({ type, sdp: sdp.endsWith('\n') ? sdp : `${sdp}\r\n` });
    if (closed) return;
    for (const candidate of pendingRemoteIce.splice(0)) await peer.addIceCandidate(candidate);
    if (signal.kind === 'offer') await describe('answer');
  }

  function close() {
    closed = true;
    peer.onicecandidate = null;
    peer.ontrack = null;
    peer.onconnectionstatechange = null;
    peer.close();
  }

  return { offer: () => describe('offer'), receive, close };
}
