import Base

# SocialCalc field tags: data, vtf expression, name definition, condfmt
# expression, validation formula, validation bound. The adapter supplies
# the record discriminator (= prefix or rule kind) for conditional fields.
def rewrite(tag: Nat, enabled: Bool) -> Bool:
  match tag:
    case 0n: False{}
    case 1n+a:
      match a:
        case 0n: True{}
        case 1n+b: enabled
