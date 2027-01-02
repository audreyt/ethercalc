import Base
import ./kernel.bend as K

law opaque_data_disabled:
  {K.rewrite(0n, False{}) == False{} : Bool}

law opaque_data_enabled:
  {K.rewrite(0n, True{}) == False{} : Bool}

law cell_formula_disabled:
  {K.rewrite(1n, False{}) == True{} : Bool}

law cell_formula_enabled:
  {K.rewrite(1n, True{}) == True{} : Bool}

law defined_name_disabled:
  {K.rewrite(2n, False{}) == False{} : Bool}

law defined_name_enabled:
  {K.rewrite(2n, True{}) == True{} : Bool}

law conditional_disabled:
  {K.rewrite(3n, False{}) == False{} : Bool}

law conditional_enabled:
  {K.rewrite(3n, True{}) == True{} : Bool}

law custom_validation_disabled:
  {K.rewrite(4n, False{}) == False{} : Bool}

law custom_validation_enabled:
  {K.rewrite(4n, True{}) == True{} : Bool}

law bound_validation_disabled:
  {K.rewrite(5n, False{}) == False{} : Bool}

law bound_validation_enabled:
  {K.rewrite(5n, True{}) == True{} : Bool}
