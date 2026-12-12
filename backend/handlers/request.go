package handlers

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	"github.com/gin-gonic/gin/binding"

	"z-reader/backend/response"
)

func isRequestBodyTooLarge(err error) bool {
	var maxBytesErr *http.MaxBytesError
	return errors.As(err, &maxBytesErr)
}

func acceptRequest(c *gin.Context, err error, invalidMsg string) bool {
	if err == nil {
		return true
	}
	if isRequestBodyTooLarge(err) {
		c.JSON(http.StatusRequestEntityTooLarge, gin.H{"error": "请求体过大"})
	} else {
		response.BadRequest(c, invalidMsg)
	}
	return false
}

func uniqueJSONFields(body []byte) bool {
	decoder := json.NewDecoder(bytes.NewReader(body))
	if token, err := decoder.Token(); err != nil || token != json.Delim('{') {
		return false
	}
	seen := make(map[string]bool)
	var value json.RawMessage
	for decoder.More() {
		token, err := decoder.Token()
		field, ok := token.(string)
		if err != nil || !ok {
			return false
		}
		key := strings.ToUpper(field)
		if seen[key] || decoder.Decode(&value) != nil {
			return false
		}
		seen[key] = true
	}
	token, err := decoder.Token()
	return err == nil && token == json.Delim('}')
}

func bindJSON(c *gin.Context, dst any, invalidMsg string) bool {
	body, err := io.ReadAll(c.Request.Body)
	if !acceptRequest(c, err, invalidMsg) {
		return false
	}
	if !utf8.Valid(body) || !uniqueJSONFields(body) || json.Unmarshal(body, dst) != nil {
		response.BadRequest(c, invalidMsg)
		return false
	}
	return acceptRequest(c, binding.Validator.ValidateStruct(dst), invalidMsg)
}
