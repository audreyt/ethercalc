import Base
import ./kernel.bend as K

law arrays_expand:
  {K.concat_action(True{}, False{}, False{}, False{}) == K.Expand{} : K.Action}

law lambda_is_value_error:
  {K.concat_action(False{}, True{}, False{}, False{}) == K.Reject{} : K.Action}

law blank_is_ignored:
  {K.concat_action(False{}, False{}, True{}, False{}) == K.Skip{} : K.Action}

law error_is_ignored:
  {K.concat_action(False{}, False{}, False{}, True{}) == K.Skip{} : K.Action}

law scalar_is_appended:
  {K.concat_action(False{}, False{}, False{}, False{}) == K.Append{} : K.Action}
