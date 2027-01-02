# Deferred scope

Decided with the product owner: providers with few users and heavy third-party setup are not ported in
the first Go release. `units.json` notes list exactly which providers are in and out; they override any
prompt that says "all providers".

For a deferred provider, keep its enum value and schema so existing rows still list, read and delete
normally, and make create, update, lease/rotate return 400 `BadRequest` with the message
`"<Provider> is not supported in this version"`. Never drop or rewrite a deferred provider's rows.
