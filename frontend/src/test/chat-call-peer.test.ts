import { afterEach, expect, it, vi } from 'vitest';
import { createAudioPeer } from '../lib/chatCallPeer';
import type { CallSignal } from '../lib/chatCallApi';

class TestPeer {
  static latest: TestPeer;
  localDescription?: RTCSessionDescriptionInit;
  remoteDescription?: RTCSessionDescriptionInit;
  connectionState: RTCPeerConnectionState = 'new';
  onicecandidate?: ((event: { candidate: { toJSON: () => RTCIceCandidateInit } }) => void) | null;
  ontrack?: ((event: RTCTrackEvent) => void) | null;
  onconnectionstatechange?: (() => void) | null;

  constructor() {
    TestPeer.latest = this;
  }

  addTrack = vi.fn();
  close = vi.fn();
  addIceCandidate = vi.fn(async () => {});
  createOffer = vi.fn(async () => ({ type: 'offer', sdp: 'local offer SDP' }) as const);
  createAnswer = vi.fn(async () => ({ type: 'answer', sdp: 'local answer SDP' }) as const);
  setRemoteDescription = vi.fn(async (value: RTCSessionDescriptionInit) => {
    this.remoteDescription = value;
  });
  setLocalDescription = vi.fn(async (value: RTCSessionDescriptionInit) => {
    this.localDescription = value;
    this.onicecandidate?.({
      candidate: { toJSON: () => ({ candidate: 'early local candidate' }) },
    });
  });
}

function init(send: (signal: CallSignal) => Promise<unknown>) {
  vi.stubGlobal('RTCPeerConnection', TestPeer);
  const stream = { getAudioTracks: () => [{}] } as MediaStream;
  return createAudioPeer({
    microphone: stream,
    iceServers: [],
    send,
    onAudio: vi.fn(),
    onState: vi.fn(),
    onFailure: vi.fn(),
  });
}

afterEach(() => vi.unstubAllGlobals());

it('delivers the local offer before any candidates gathered during setLocalDescription', async () => {
  let advance = () => {};
  const offerSaved = new Promise<void>((resolve) => {
    advance = resolve;
  });
  const send = vi.fn(async (signal: CallSignal) => {
    if (signal.kind === 'offer') await offerSaved;
  });
  const media = init(send);

  const pending = media.offer();
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  expect(send).toHaveBeenNthCalledWith(1, {
    kind: 'offer',
    data: { type: 'offer', sdp: 'local offer SDP' },
  });

  advance();
  await pending;
  expect(send).toHaveBeenNthCalledWith(2, {
    kind: 'ice',
    data: { candidate: 'early local candidate' },
  });
});

it('queues remote candidates until an offer and sends the answer before new ICE', async () => {
  const send = vi.fn(async () => {});
  const media = init(send);
  const candidate = { candidate: 'remote candidate' };
  await media.receive({ kind: 'ice', data: candidate });
  expect(TestPeer.latest.addIceCandidate).not.toHaveBeenCalled();

  await media.receive({ kind: 'offer', data: { type: 'offer', sdp: 'remote offer SDP' } });
  expect(TestPeer.latest.setRemoteDescription).toHaveBeenCalledWith({
    type: 'offer',
    sdp: 'remote offer SDP\r\n',
  });
  expect(TestPeer.latest.addIceCandidate).toHaveBeenCalledWith(candidate);
  expect(send.mock.calls).toEqual([
    [{ kind: 'answer', data: { type: 'answer', sdp: 'local answer SDP' } }],
    [{ kind: 'ice', data: { candidate: 'early local candidate' } }],
  ]);
  media.close();
  expect(TestPeer.latest.close).toHaveBeenCalledOnce();
  expect(TestPeer.latest.onicecandidate).toBeNull();
});
