import Base

type SlotMode is Data:
  SmEmpty{}
  SmLegacy{}
  SmProportional{}

type AxisRegime is Data:
  ArZero{}
  ArPositiveOnly{}
  ArNegativeOnly{}
  ArMixed{}

type ValueSign is Data:
  VsNeg{}
  VsZero{}
  VsPos{}

type BarPlacement is Data:
  BpAtZero{}
  BpRightOfZero{}
  BpLeftOfZero{}

def choose_slot(cond: Bool, yes: SlotMode, no: SlotMode) -> SlotMode:
  match cond:
    case True{}: yes
    case False{}: no

def slot_mode(total: Nat, count: Nat) -> SlotMode:
  match total:
    case 0n: SmEmpty{}
    case 1n+t:
      match count:
        case 0n: SmEmpty{}
        case 1n+c:
          choose_slot(Nat.is_le(Nat.mul(1n+c, 5n), 1n+t), SmLegacy{}, SmProportional{})

def legacy_bar_step(total: Nat, count: Nat) -> Nat:
  match count:
    case 0n: 0n
    case 1n+c: Nat.sub(Nat.div(total, 1n+c), 4n)

def axis_regime(has_neg: Bool, has_pos: Bool) -> AxisRegime:
  match has_neg:
    case False{}:
      match has_pos:
        case False{}: ArZero{}
        case True{}: ArPositiveOnly{}
    case True{}:
      match has_pos:
        case False{}: ArNegativeOnly{}
        case True{}: ArMixed{}

def bar_placement(regime: AxisRegime, sign: ValueSign) -> BarPlacement:
  match regime:
    case ArZero{}: BpAtZero{}
    case ArPositiveOnly{}:
      match sign:
        case VsPos{}: BpRightOfZero{}
        case VsZero{}: BpAtZero{}
        case VsNeg{}: BpAtZero{}
    case ArNegativeOnly{}:
      match sign:
        case VsNeg{}: BpLeftOfZero{}
        case VsZero{}: BpAtZero{}
        case VsPos{}: BpAtZero{}
    case ArMixed{}:
      match sign:
        case VsNeg{}: BpLeftOfZero{}
        case VsZero{}: BpAtZero{}
        case VsPos{}: BpRightOfZero{}

def show_zero_axis(regime: AxisRegime) -> Bool:
  match regime:
    case ArZero{}: False{}
    case ArPositiveOnly{}: False{}
    case ArNegativeOnly{}: True{}
    case ArMixed{}: True{}

# Line and scatter charts draw one pixel per unit from the bottom margin while
# every value is on the canvas that way, else the whole range between margins.
type PlotScale is Data:
  PsPixels{}
  PsFitted{}

def plot_scale(has_neg: Bool, too_high: Bool) -> PlotScale:
  match has_neg:
    case True{}: PsFitted{}
    case False{}:
      match too_high:
        case True{}: PsFitted{}
        case False{}: PsPixels{}

# A pie shows sizes: a negative value gets a slice of its size, zero gets none.
def pie_slice(sign: ValueSign) -> Bool:
  match sign:
    case VsNeg{}: True{}
    case VsZero{}: False{}
    case VsPos{}: True{}

def enc_slot(s: SlotMode) -> Nat:
  match s:
    case SmEmpty{}: 0n
    case SmLegacy{}: 1n
    case SmProportional{}: 2n

def enc_regime(r: AxisRegime) -> Nat:
  match r:
    case ArZero{}: 0n
    case ArPositiveOnly{}: 1n
    case ArNegativeOnly{}: 2n
    case ArMixed{}: 3n

def enc_place(p: BarPlacement) -> Nat:
  match p:
    case BpAtZero{}: 0n
    case BpRightOfZero{}: 1n
    case BpLeftOfZero{}: 2n

def choose_sign(cond: Bool, yes: ValueSign, no: ValueSign) -> ValueSign:
  match cond:
    case True{}: yes
    case False{}: no

def decode_sign(+code: Nat) -> ValueSign:
  choose_sign(Nat.is_eq(code, 0n), VsNeg{},
    choose_sign(Nat.is_eq(code, 1n), VsZero{}, VsPos{}))

def probe_slot_mode(total: Nat, count: Nat) -> Nat:
  enc_slot(slot_mode(total, count))

def probe_axis_regime(has_neg: Bool, has_pos: Bool) -> Nat:
  enc_regime(axis_regime(has_neg, has_pos))

def probe_bar_placement(has_neg: Bool, has_pos: Bool, sign_code: Nat) -> Nat:
  enc_place(bar_placement(axis_regime(has_neg, has_pos), decode_sign(sign_code)))

def probe_show_zero_axis(has_neg: Bool, has_pos: Bool) -> Bool:
  show_zero_axis(axis_regime(has_neg, has_pos))

def enc_scale(s: PlotScale) -> Nat:
  match s:
    case PsPixels{}: 0n
    case PsFitted{}: 1n

def probe_plot_scale(has_neg: Bool, too_high: Bool) -> Nat:
  enc_scale(plot_scale(has_neg, too_high))

def probe_pie_slice(sign_code: Nat) -> Bool:
  pie_slice(decode_sign(sign_code))
