## Default Permission

Default permissions for tauri-plugin-mediapipe: everything except network access.

#### This default permission set includes the following:

- `allow-init`
- `allow-ensure-model`
- `allow-read-model`
- `allow-list-models`
- `allow-remove-model`
- `allow-import-model`

## Permission Table

<table>
<tr>
<th>Identifier</th>
<th>Description</th>
</tr>


<tr>
<td>

`mediapipe:allow-download-model`

</td>
<td>

Enables the download_model command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`mediapipe:deny-download-model`

</td>
<td>

Denies the download_model command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`mediapipe:allow-ensure-model`

</td>
<td>

Enables the ensure_model command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`mediapipe:deny-ensure-model`

</td>
<td>

Denies the ensure_model command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`mediapipe:allow-import-model`

</td>
<td>

Enables the import_model command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`mediapipe:deny-import-model`

</td>
<td>

Denies the import_model command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`mediapipe:allow-init`

</td>
<td>

Enables the init command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`mediapipe:deny-init`

</td>
<td>

Denies the init command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`mediapipe:allow-list-models`

</td>
<td>

Enables the list_models command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`mediapipe:deny-list-models`

</td>
<td>

Denies the list_models command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`mediapipe:allow-read-model`

</td>
<td>

Enables the read_model command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`mediapipe:deny-read-model`

</td>
<td>

Denies the read_model command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`mediapipe:allow-remove-model`

</td>
<td>

Enables the remove_model command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`mediapipe:deny-remove-model`

</td>
<td>

Denies the remove_model command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`mediapipe:allow-download`

</td>
<td>

Allows downloading model files (this repo's GitHub Releases first, official MediaPipe bucket second).

</td>
</tr>

<tr>
<td>

`mediapipe:deny-download`

</td>
<td>

Denies all network access for model downloads; only locally cached models can be used.

</td>
</tr>
</table>
