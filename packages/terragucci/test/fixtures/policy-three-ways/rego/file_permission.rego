# rego/file_permission.rego
package main

deny contains {"msg": msg, "resource": rc.address} if {
	some rc in input.resource_changes
	rc.type == "local_file"
	"create" in rc.change.actions
	rc.change.after.file_permission != "0600"
	msg := "local_file must have file_permission \"0600\""
}
