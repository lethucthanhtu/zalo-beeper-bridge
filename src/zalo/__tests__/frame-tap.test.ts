import { describe, expect, it } from 'vitest';
import { describeControls, installFrameTap, readHeader, rerouteFrame } from '../frame-tap.ts';

/** Builds a websocket frame: 4-byte header (version, cmd LE, subCmd) followed by a JSON body. */
function frame(version: number, cmd: number, subCmd: number, body = '{"data":"x","encrypt":2}'): Buffer {
  const header = Buffer.alloc(4);
  header.writeUInt8(version, 0);
  header.writeUInt16LE(cmd, 1);
  header.writeInt8(subCmd, 3);
  return Buffer.concat([header, Buffer.from(body)]);
}

describe('frame tap', () => {
  it('rewrites E2EE DM pushes (cmd 551) to the DM cmd 501, payload untouched', () => {
    const original = frame(1, 551, 0);
    const routed = rerouteFrame(original);
    expect(readHeader(routed)).toEqual({ version: 1, cmd: 501, subCmd: 0 });
    expect(routed.subarray(4).equals(original.subarray(4))).toBe(true);
    expect(readHeader(original)?.cmd).toBe(551); // input not mutated
  });

  it('leaves every other frame alone', () => {
    for (const untouchedFrame of [frame(1, 501, 0), frame(1, 521, 0), frame(1, 551, 1), frame(2, 551, 0)]) {
      expect(rerouteFrame(untouchedFrame)).toBe(untouchedFrame);
    }
  });

  it('wraps the listener websocket once and feeds the rerouted frame to zca-js', () => {
    const seen: number[] = [];
    const ws = { onmessage: (event: { data: unknown }) => void seen.push(readHeader(event.data as Buffer)!.cmd) };
    const listener = { ws };
    installFrameTap(listener);
    installFrameTap(listener); // idempotent per websocket
    ws.onmessage({ data: frame(1, 551, 0) });
    ws.onmessage({ data: frame(1, 521, 0) });
    expect(seen).toEqual([501, 521]);
  });
});

describe('describeControls', () => {
  it('names each control and its shape without values', () => {
    const decoded = {
      data: { controls: [{ content: { act_type: 'group', act: 'join', data: { caller: 'secret-id', video: 1 } } }] },
    };
    const lines = describeControls(decoded);
    expect(lines).toEqual([
      'act_type=group act=join shape={act_type:string,act:string,data:{caller:string,video:number}}',
    ]);
    expect(lines.join()).not.toContain('secret-id');
    expect(describeControls({ data: {} })).toEqual([]);
    expect(describeControls(null)).toEqual([]);
  });

  it('expands the JSON string data of voip controls, showing only small enum numbers', () => {
    const data = JSON.stringify({ callId: 123456789, callType: 1, caller: 'secret-id', extra: { video: 0 } });
    const lines = describeControls({ data: { controls: [{ content: { act_type: 'voip', act: 'request', data } }] } });
    expect(lines).toEqual([
      'act_type=voip act=request shape={act_type:string,act:string,data:json{callId:number,callType:number=1,caller:string,extra:{video:number=0}}}',
    ]);
    expect(lines.join()).not.toContain('secret-id');
    expect(lines.join()).not.toContain('123456789');
  });
});
