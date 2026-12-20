/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

export type KeyInput = string;

const validKeys = new Set(
  (
    '0\t1\t2\t3\t4\t5\t6\t7\t8\t9\tPower\tEject\tAbort\tHelp\tBackspace\tTab\tNumpad5\tNumpadEnter\tEnter\t\r\t\n\t' +
    'ShiftLeft\tShiftRight\tControlLeft\tControlRight\tAltLeft\tAltRight\tPause\tCapsLock\tEscape\tConvert\tNonConvert\tSpace\t' +
    'Numpad9\tPageUp\tNumpad3\tPageDown\tEnd\tNumpad1\tHome\tNumpad7\tArrowLeft\tNumpad4\tNumpad8\tArrowUp\tArrowRight\tNumpad6\t' +
    'Numpad2\tArrowDown\tSelect\tOpen\tPrintScreen\tInsert\tNumpad0\tDelete\tNumpadDecimal\t' +
    'Digit0\tDigit1\tDigit2\tDigit3\tDigit4\tDigit5\tDigit6\tDigit7\tDigit8\tDigit9\t' +
    'KeyA\tKeyB\tKeyC\tKeyD\tKeyE\tKeyF\tKeyG\tKeyH\tKeyI\tKeyJ\tKeyK\tKeyL\tKeyM\tKeyN\tKeyO\tKeyP\tKeyQ\tKeyR\tKeyS\tKeyT\tKeyU\tKeyV\tKeyW\tKeyX\tKeyY\tKeyZ\t' +
    'MetaLeft\tMetaRight\tContextMenu\tNumpadMultiply\tNumpadAdd\tNumpadSubtract\tNumpadDivide\t' +
    'F1\tF2\tF3\tF4\tF5\tF6\tF7\tF8\tF9\tF10\tF11\tF12\tF13\tF14\tF15\tF16\tF17\tF18\tF19\tF20\tF21\tF22\tF23\tF24\t' +
    'NumLock\tScrollLock\tAudioVolumeMute\tAudioVolumeDown\tAudioVolumeUp\tMediaTrackNext\tMediaTrackPrevious\tMediaStop\tMediaPlayPause\t' +
    'Semicolon\tEqual\tNumpadEqual\tComma\tMinus\tPeriod\tSlash\tBackquote\tBracketLeft\tBackslash\tBracketRight\tQuote\t' +
    'AltGraph\tProps\tCancel\tClear\tShift\tControl\tAlt\tAccept\tModeChange\t \tPrint\tExecute\t\u0000\t' +
    'a\tb\tc\td\te\tf\tg\th\ti\tj\tk\tl\tm\tn\to\tp\tq\tr\ts\tt\tu\tv\tw\tx\ty\tz\tMeta\t' +
    "*\t+\t-\t/\t;\t=\t,\t.\t`\t[\t\\\t]\t'\tAttn\tCrSel\tExSel\tEraseEof\tPlay\tZoomOut\t)\t!\t@\t#\t$\t%\t^\t&\t(\t" +
    'A\tB\tC\tD\tE\tF\tG\tH\tI\tJ\tK\tL\tM\tN\tO\tP\tQ\tR\tS\tT\tU\tV\tW\tX\tY\tZ\t' +
    ':\t<\t_\t>\t?\t~\t{\t|\t}\t"\tSoftLeft\tSoftRight\tCamera\tCall\tEndCall\tVolumeDown\tVolumeUp'
  ).split('\t'),
);

function throwIfInvalidKey(key: string): KeyInput {
  if (validKeys.has(key)) return key as KeyInput;
  throw new Error(
    `${key} is invalid. Valid keys are: ${Array.from(validKeys.values()).join(',')}.`,
  );
}

export function parseKey(keyInput: string): [KeyInput, ...KeyInput[]] {
  let key = '';
  const result: KeyInput[] = [];
  for (const ch of keyInput) {
    if (ch === '+' && key) {
      result.push(throwIfInvalidKey(key));
      key = '';
    } else {
      key += ch;
    }
  }
  if (key) result.push(throwIfInvalidKey(key));
  if (result.length === 0)
    throw new Error(`Key ${keyInput} could not be parsed.`);
  if (new Set(result).size !== result.length) {
    throw new Error(`Key ${keyInput} contains duplicate keys.`);
  }
  return [result.at(-1), ...result.slice(0, -1)] as [KeyInput, ...KeyInput[]];
}
