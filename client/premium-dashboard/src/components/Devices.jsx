// The four kinds of device, each drawn around its own middle, so that a line between two of
// them meets both. `half` and `top` are how far its edges are from there, and `screen` is
// where its content sits: how far down, and how large.
const DEVICES = {
  laptop: {
    half: 92,
    top: 66,
    screen: 'translate(0 -10) scale(0.88)',
    body: (
      <>
        <rect className="device-shell" x="-92" y="-66" width="184" height="122" rx="10" />
        <rect className="device-screen" x="-86" y="-60" width="172" height="110" rx="5" />
        <path className="device-deck" d="M-108 56h216v3a7 7 0 0 1-7 7h-202a7 7 0 0 1-7-7z" />
        <path className="device-notch" d="M-18 56h36a4 4 0 0 1-4 4h-28a4 4 0 0 1-4-4z" />
      </>
    )
  },
  desktop: {
    half: 96,
    top: 74,
    screen: 'translate(0 -18) scale(0.88)',
    body: (
      <>
        <path className="device-deck" d="M-13 46h26l4 20h-34z" />
        <rect className="device-deck" x="-40" y="65" width="80" height="6" rx="3" />
        <rect className="device-shell" x="-96" y="-74" width="192" height="122" rx="9" />
        <rect className="device-screen" x="-90" y="-68" width="180" height="110" rx="5" />
      </>
    )
  },
  tablet: {
    half: 62,
    top: 82,
    screen: 'translate(0 -8) scale(0.82)',
    body: (
      <>
        <rect className="device-shell" x="-62" y="-82" width="124" height="164" rx="14" />
        <rect className="device-screen" x="-55" y="-75" width="110" height="150" rx="8" />
      </>
    )
  },
  phone: {
    half: 45,
    top: 86,
    screen: 'translate(0 -8) scale(0.62)',
    body: (
      <>
        <rect className="device-shell" x="-45" y="-86" width="90" height="172" rx="17" />
        <rect className="device-screen" x="-40" y="-81" width="80" height="162" rx="13" />
        <rect className="device-shell" x="-11" y="-76" width="22" height="5" rx="2.5" />
      </>
    )
  }
};

export const edges = (kind) => DEVICES[kind];

export default function Device({ kind, children }) {
  const { body, screen } = DEVICES[kind];
  return (
    <g className="device">
      {body}
      <g transform={screen}>{children}</g>
    </g>
  );
}
