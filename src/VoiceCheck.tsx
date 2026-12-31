import { useState } from 'react'
import { listenFields, routeNames, type Listening, type VoicePlan } from './dialogueReview.ts'

export function VoiceCheck({
  plan,
  value,
  change,
  disabled,
  reveal,
}: {
  plan: VoicePlan
  value: Listening
  change: (v: Listening) => void
  disabled: boolean
  reveal: boolean
}) {
  const [compared, compare] = useState<string>()
  const show = reveal && compared === value.heard
  return (
    <fieldset className="dc-listening" disabled={disabled}>
      <legend>对白核对</legend>
      <label>
        实听原句
        <textarea
          rows={2}
          maxLength={4000}
          placeholder="只填实际听到的台词，不带角色名。额外人声另记在依据中。"
          value={value.heard}
          onChange={(e) => {
            compare(undefined)
            change({ ...value, heard: e.target.value })
          }}
        />
      </label>
      <div>
        <button
          type="button"
          disabled={!reveal || !value.heard.trim()}
          aria-expanded={show}
          onClick={() => compare(show ? undefined : value.heard)}
        >
          {show ? '隐藏原句' : '核对原句'}
        </button>
        {show && (
          <p>
            {routeNames[plan.route]} · {plan.speakers.join('、')}　{plan.words}
          </p>
        )}
      </div>
      {(Object.keys(listenFields) as (keyof typeof listenFields)[]).map((k) => (
        <label key={k}>
          {listenFields[k]}
          <select
            aria-label={listenFields[k]}
            value={value[k] === undefined ? '' : String(value[k])}
            onChange={(e) => {
              const next = { ...value }
              if (!e.target.value) delete next[k]
              else next[k] = e.target.value === 'true'
              change(next)
            }}
          >
            <option value="">待核对</option>
            <option value="true">符合</option>
            <option value="false">不符</option>
          </select>
        </label>
      ))}
    </fieldset>
  )
}
