// tgmux: stub of botmux (MIT) src/core/traex-native-continuation.ts: only the event type the TRAE transcript reader returns. See THIRD_PARTY_NOTICES.md.
export interface TraexNativeTurnLifecycleEvent {
  readonly kind: 'started' | 'ended';
  readonly turnId: string;
  readonly rootTurnId?: string;
}
