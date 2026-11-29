import { api } from './api';
import { createRequestKey } from './requestKey';

export type CallStatus =
  'ringing' | 'accepted' | 'ended' | 'declined' | 'cancelled' | 'missed' | 'failed';

export type CallInfo = {
  id: string;
  chat_id: string;
  caller_id: string;
  callee_id: string;
  peer_name: string;
  status: CallStatus;
  can_control: boolean;
};

export type EndReason = 'declined' | 'cancelled' | 'ended' | 'failed';

export type CallSignal =
  | { kind: 'offer'; data: { type: 'offer'; sdp: string } }
  | { kind: 'answer'; data: { type: 'answer'; sdp: string } }
  | { kind: 'ice'; data: RTCIceCandidateInit };

type CallDelivery = {
  call: CallInfo;
  signals: (CallSignal & { seq: number })[];
  ice_servers: RTCIceServer[];
};

function callPath(id: string) {
  return `/chat-calls/${encodeURIComponent(id)}`;
}

export function createChatCallApi(deviceId: string) {
  const query = `device_id=${encodeURIComponent(deviceId)}`;
  return {
    active: () => api<{ enabled: boolean; call: CallInfo | null }>(`/chat-calls/active?${query}`),
    detail: (id: string, after: number) =>
      api<CallDelivery>(`${callPath(id)}?${query}&after=${after}`),
    start: (chatId: string) =>
      api<CallInfo>(`/chats/${encodeURIComponent(chatId)}/calls`, {
        method: 'POST',
        body: { device_id: deviceId },
        key: createRequestKey(),
      }),
    accept: (id: string) =>
      api<CallInfo>(`${callPath(id)}/accept`, {
        method: 'POST',
        body: { device_id: deviceId },
      }),
    end: (id: string, reason: EndReason) =>
      api<CallInfo>(`${callPath(id)}/end`, {
        method: 'POST',
        keepalive: true,
        body: { device_id: deviceId, reason },
      }),
    signal: (id: string, signal: CallSignal) =>
      api<{ seq: number }>(`${callPath(id)}/signals`, {
        method: 'POST',
        body: { device_id: deviceId, key: createRequestKey(), ...signal },
      }),
  };
}
