# The 422 names its fields

A form can now show the server's refusal at the field that caused it. A request body that fails its schema now answers 422 with `fieldErrors`, mapping field name (such as `lines[0].qty`) to message, and the response never includes the sent value.
