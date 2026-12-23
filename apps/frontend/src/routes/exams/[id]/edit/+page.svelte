<script>
  import { page } from '$app/stores'
  import ExamForm from '$lib/components/ExamForm.svelte'
</script>

<ExamForm examId={$page.params.id} />
