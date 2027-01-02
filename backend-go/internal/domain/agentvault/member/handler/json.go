package handler

import "encoding/json"

func marshal(fields map[string]any) ([]byte, error) { return json.Marshal(fields) }
